import {
  assembleVelocityDrawItem,
  type VelocityMeshRecordInput,
} from '@forgeax/engine-shader/kernel-frame';

// Automatic synchronization of ECS `Terrain` heightfield entities onto `KernelSceneSource`
// using GPU-baked `rgba16float` `2d-array` layer textures (`KernelTerrainLayerBaker`) on both
// 4-BGL WebGPU/Dawn and WebGL2 (`uniformFallbackSurface`), supporting >4 layers, weight-detail
// maps, height-blended layers, material-ID encoding, custom `surfaceWgsl`, and graceful Tier 2
// CPU fallback on devices lacking float16 render/filter support.

import {
  type AssetHandle,
  type MaterialAsset,
  type MaterialValue,
  materialValuesToLinearRuntime,
  type TerrainAsset,
  type TextureAsset,
} from '@forgeax/engine-types';
import type {
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardRenderObjectInput,
} from '../../core-index.js';
import type { SceneVelocityDrawItem } from '../../pipeline/features/scene-velocity-feature.js';
import { LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE } from '../../pso-key.js';
import {
  type BakedTerrainLayerArrays,
  KernelTerrainLayerBaker,
  type TerrainBakeLayerInput,
  type TerrainBakeSourceImage,
  type TerrainLayerBakeHostAdapter,
} from './layers.js';
import {
  buildTerrainSectionLodMeshData,
  computeTerrainSectionLodPlan,
  terrainLodDistanceScale,
  terrainMaxLodForSubsection,
  terrainSectionSeamMask,
} from './terrain-lod-mesh.js';
import {
  buildTerrainBakedIds4BglShader,
  buildTerrainBakedIdsCardCaptureShader,
  buildTerrainBakedIdsDeferredGbufferShader,
  buildTerrainBakedIdsRtHitEvalWgsl,
  buildTerrainBakedWeights4BglShader,
  buildTerrainBakedWeightsCardCaptureShader,
  buildTerrainBakedWeightsDeferredGbufferShader,
  buildTerrainBakedWeightsRtHitEvalWgsl,
  buildTerrainUniformFallbackSurfaceSpec,
  hashTerrainSurfaceWgsl,
  TERRAIN_BAKED_CUSTOM_LAYOUT,
  TERRAIN_BAKED_EXTRA_VEC4_COUNT,
  TERRAIN_IDS_CARD_SHADER_KEY,
  TERRAIN_IDS_RT_HIT_EVAL_SHADER_KEY,
  TERRAIN_IDS_SHADER_KEY,
  TERRAIN_RT_HIT_EVAL_EXTRA_BINDINGS,
  TERRAIN_WEIGHTS_CARD_SHADER_KEY,
  TERRAIN_WEIGHTS_RT_HIT_EVAL_SHADER_KEY,
  TERRAIN_WEIGHTS_SHADER_KEY,
  terrainCustomSurfaceUsesTime,
} from './terrain-shaders.js';

export {
  buildTerrainBakedIds4BglShader,
  buildTerrainBakedIdsRtHitEvalWgsl,
  buildTerrainBakedWeights4BglShader,
  buildTerrainBakedWeightsRtHitEvalWgsl,
  TERRAIN_BAKED_CUSTOM_LAYOUT,
  TERRAIN_IDS_RT_HIT_EVAL_SHADER_KEY,
  TERRAIN_RT_HIT_EVAL_EXTRA_BINDINGS,
  TERRAIN_WEIGHTS_RT_HIT_EVAL_SHADER_KEY,
} from './terrain-shaders.js';

export interface SubmittedTerrainSurfaceLike {
  readonly vertices: number;
  readonly width: number;
  readonly lod: number;
  readonly neighbors: readonly number[];
  readonly textureWidth: number;
  readonly textureHeight: number;
  readonly sectionIndex: number;
  readonly heights: Uint8Array;
}

export type SubmittedTerrainSectionLike = Readonly<
  Record<'entity' | 'section' | 'asset' | 'version', number>
> & {
  readonly surface: SubmittedTerrainSurfaceLike;
  readonly translation: readonly [number, number, number];
  readonly sectionOrigin: readonly [number, number];
};

type SubmittedTerrainSection = SubmittedTerrainSectionLike;

export interface KernelTerrainRuntimeHooks {
  readonly Terrain: { readonly name: string };
  readonly Transform: unknown;
  readonly GlobalTransform: unknown;
  readonly ShadowParticipation: unknown;
  readonly runtimeAssetReference: (reg: unknown, guid: string) => number | undefined;
  readonly terrainHeightAtlas: (asset: TerrainAsset) => {
    readonly tileColumns: number;
    readonly tileRows: number;
  };
  readonly terrainHeightMipOffset: (w: number, h: number, mips: number) => number;
  readonly parseKtx2: (
    bytes: Uint8Array,
  ) => { readonly ok: true; readonly value: unknown } | { readonly ok: false };
  readonly transcodeKtx2: (
    parsed: unknown,
    fmt: 'rgba8unorm',
  ) => Promise<
    | {
        readonly ok: true;
        readonly value: {
          readonly mips: readonly {
            readonly width: number;
            readonly height: number;
            readonly data: Uint8Array;
          }[];
        };
      }
    | { readonly ok: false }
  >;
  readonly transcodeBasis: (
    bytes: Uint8Array,
    fmt: 'rgba8unorm',
  ) => Promise<
    | {
        readonly ok: true;
        readonly value: {
          readonly mips: readonly {
            readonly width: number;
            readonly height: number;
            readonly data: Uint8Array;
          }[];
        };
      }
    | { readonly ok: false }
  >;
}

let TERRAIN_HOOKS!: KernelTerrainRuntimeHooks;
export function configureKernelTerrainHooks(hooks: KernelTerrainRuntimeHooks): void {
  TERRAIN_HOOKS = hooks;
}
export function getKernelTerrainHooks(): KernelTerrainRuntimeHooks {
  return TERRAIN_HOOKS;
}

type World = {
  readonly assets?: unknown;
  readonly components: { resolve(name: string): unknown };
  query(spec: unknown): {
    readonly ok: boolean;
    readonly value: {
      forEach(
        fn: (row: {
          readonly entity: number;
          get(c: unknown): {
            readonly asset: number;
            readonly lod0Diameter?: number;
            readonly forcedLod?: number;
          };
        }) => void,
      ): void;
    };
  };
  get(
    entity: unknown,
    comp: unknown,
  ):
    | {
        readonly ok: true;
        readonly value: {
          readonly world: Float32Array;
          readonly pos: Float32Array;
          readonly cast?: boolean;
          readonly receive?: boolean;
        };
      }
    | { readonly ok: false };
};

const TERRAIN_ENTITY_BASE = 0x3000_0000;
const TERRAIN_DEFAULT_DETAIL_KEY = 'ecs.terrain:default-detail';
const TERRAIN_DEFAULT_WEIGHT_KEY = 'ecs.terrain:default-weight';
const MAX_LOD_MESH_VARIANTS_PER_SECTION = 4;

const DEFAULT_LAYER_PALETTE: readonly (readonly [number, number, number])[] = [
  [0.42, 0.48, 0.32],
  [0.54, 0.46, 0.36],
  [0.46, 0.45, 0.43],
  [0.72, 0.72, 0.74],
];

interface AssetSnapshotLike {
  read<T>(handle: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryLike {
  findByGuid?(guid: string): AssetHandle | undefined;
  revision(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotLike } | { readonly ok: false };
}

function getWorldAssetRegistry(world: World): AssetRegistryLike | undefined {
  const reg = (world as unknown as { readonly assets?: Partial<AssetRegistryLike> | null }).assets;
  return reg && typeof reg.snapshot === 'function' ? (reg as AssetRegistryLike) : undefined;
}

function resolveRegistryGuid(registry: AssetRegistryLike, guid: string): AssetHandle | undefined {
  if (!guid) return undefined;
  const viaRuntime = TERRAIN_HOOKS.runtimeAssetReference(registry, guid);
  if (viaRuntime !== undefined) return viaRuntime as AssetHandle;
  return registry.findByGuid?.(guid);
}

function readAssetSnapshot<T>(registry: AssetRegistryLike, handle: AssetHandle): T | undefined {
  const snapRes = registry.snapshot(handle);
  if (!snapRes.ok) return undefined;
  try {
    const readRes = snapRes.value.read<T>(Number(handle));
    return readRes.ok ? readRes.value : undefined;
  } finally {
    snapRes.value.dispose();
  }
}

function mergeTerrainMaterialParentChainValues(
  chain: readonly MaterialAsset[],
): Record<string, MaterialValue | null | undefined> {
  const mergedValues: Record<string, MaterialValue | null | undefined> = {};
  for (let i = chain.length - 1; i >= 0; i--) {
    const mat = chain[i];
    if (mat === undefined) continue;
    const params = (
      mat as {
        readonly parameters?: readonly { readonly name: string; readonly default?: unknown }[];
      }
    ).parameters;
    if (Array.isArray(params)) {
      for (const p of params) {
        if (p.default !== undefined && mergedValues[p.name] === undefined) {
          mergedValues[p.name] = p.default as MaterialValue;
        }
      }
    }
    if (mat.values !== undefined) {
      for (const [k, v] of Object.entries(mat.values)) {
        if (v !== undefined) mergedValues[k] = v;
      }
    }
  }
  return mergedValues;
}

function resolveMaterialWithParent(
  registry: AssetRegistryLike,
  ref: unknown,
): { readonly asset: MaterialAsset | undefined; readonly rev: string } {
  const leafHandle =
    typeof ref === 'number' && ref > 0
      ? (ref as unknown as AssetHandle)
      : typeof ref === 'string' && ref.length > 0
        ? resolveRegistryGuid(registry, ref)
        : undefined;
  if (leafHandle === undefined) return { asset: undefined, rev: '0' };

  const chain: MaterialAsset[] = [];
  const revs: number[] = [];
  const visited = new Set<number>();
  let cursor: number | undefined = Number(leafHandle);
  while (cursor !== undefined && !visited.has(cursor) && chain.length < 16) {
    visited.add(cursor);
    const revRes = registry.revision(cursor as unknown as AssetHandle);
    revs.push(revRes.ok ? revRes.value : 0);
    const mat = readAssetSnapshot<MaterialAsset>(registry, cursor as unknown as AssetHandle);
    if (mat === undefined || mat.kind !== 'material') break;
    chain.push(mat);
    const parentRef = (mat as { readonly parent?: unknown }).parent;
    if (typeof parentRef === 'string' && parentRef.length > 0) {
      const next = resolveRegistryGuid(registry, parentRef);
      cursor = next === undefined ? undefined : Number(next);
    } else if (typeof parentRef === 'number' && parentRef > 0) {
      cursor = parentRef;
    } else {
      cursor = undefined;
    }
  }
  if (chain.length === 0) return { asset: undefined, rev: '0' };
  if (chain.length === 1) return { asset: chain[0], rev: revs.join('/') };

  const mergedValues = mergeTerrainMaterialParentChainValues(chain);
  const head = chain[0];
  if (head === undefined) return { asset: undefined, rev: '0' };
  return {
    asset: { ...head, values: mergedValues } as MaterialAsset,
    rev: revs.join('/'),
  };
}

function extractTexHandle(registry: AssetRegistryLike, val: unknown): AssetHandle | undefined {
  if (typeof val === 'number' && val > 0) return val as unknown as AssetHandle;
  if (typeof val === 'string' && val.length > 0) return resolveRegistryGuid(registry, val);
  if (val !== null && val !== undefined && typeof val === 'object') {
    const rec = val as { readonly texture?: unknown; readonly guid?: unknown };
    if (typeof rec.texture === 'number' && rec.texture > 0) {
      return rec.texture as unknown as AssetHandle;
    }
    if (typeof rec.texture === 'string') return resolveRegistryGuid(registry, rec.texture);
    if (typeof rec.guid === 'string') return resolveRegistryGuid(registry, rec.guid);
  }
  return undefined;
}

interface DecodedTerrainKtx2 {
  readonly rev: number;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

function resolveSourceImage(
  registry: AssetRegistryLike,
  val: unknown,
  decodedKtx2: Map<number, DecodedTerrainKtx2>,
  pendingKtx2: Set<string>,
  placeholderEncodedTextures: Set<number>,
  forceLinear: boolean,
): { readonly image: TerrainBakeSourceImage | undefined; readonly sig: string } {
  const handle = extractTexHandle(registry, val);
  if (handle === undefined) return { image: undefined, sig: 'none' };
  const num = Number(handle);
  const revRes = registry.revision(handle);
  if (!revRes.ok) return { image: undefined, sig: 'none' };
  const tex = readAssetSnapshot<TextureAsset>(registry, handle);
  if (tex === undefined || tex.kind !== 'texture' || tex.data.byteLength < 4) {
    return { image: undefined, sig: 'none' };
  }
  const srgb = !forceLinear && tex.colorSpace === 'srgb';
  const encoding = (tex as { readonly encoding?: string }).encoding;
  if (encoding === 'ktx2' || encoding === 'basis') {
    const cached = decodedKtx2.get(num);
    if (cached !== undefined && cached.rev === revRes.value) {
      placeholderEncodedTextures.delete(num);
      const key = `ktx2:${num}:${revRes.value}:${cached.width}x${cached.height}:${srgb ? 1 : 0}`;
      return {
        image: {
          key,
          width: cached.width,
          height: cached.height,
          data: cached.data,
          srgb,
        },
        sig: key,
      };
    }
    placeholderEncodedTextures.add(num);
    const jobKey = `${num}:${revRes.value}`;
    if (!pendingKtx2.has(jobKey)) {
      pendingKtx2.add(jobKey);
      const bytes = tex.data.slice();
      const targetRev = revRes.value;
      void (async () => {
        try {
          const parsed = TERRAIN_HOOKS.parseKtx2(bytes);
          const decoded = parsed.ok
            ? await TERRAIN_HOOKS.transcodeKtx2(parsed.value, 'rgba8unorm')
            : await TERRAIN_HOOKS.transcodeBasis(bytes, 'rgba8unorm');
          const mip0 = decoded.ok ? decoded.value.mips[0] : undefined;
          if (mip0 !== undefined) {
            decodedKtx2.set(num, {
              rev: targetRev,
              width: mip0.width,
              height: mip0.height,
              data: new Uint8Array(mip0.data),
            });
          }
        } finally {
          pendingKtx2.delete(jobKey);
        }
      })();
    }
    return { image: undefined, sig: `ktx2-pending:${num}:${revRes.value}` };
  }
  const shape = (
    tex as {
      readonly shape?: { readonly extent?: { readonly width: number; readonly height: number } };
    }
  ).shape;
  const width = shape?.extent?.width ?? (tex as { readonly width?: number }).width ?? 0;
  const height = shape?.extent?.height ?? (tex as { readonly height?: number }).height ?? 0;
  if (width <= 0 || height <= 0) return { image: undefined, sig: 'none' };
  const key = `tex:${num}:${revRes.value}:${width}x${height}:${srgb ? 1 : 0}`;
  return {
    image: {
      key,
      width,
      height,
      data: tex.data,
      srgb,
    },
    sig: key,
  };
}

function writeTopTwoLayerIdTexel(
  data: Uint8Array,
  o: number,
  weights: Float32Array | ArrayLike<number>,
  base: number,
  layerCount: number,
): void {
  let bestId = 255;
  let bestW = -1;
  let secondId = 255;
  let secondW = -1;
  for (let l = 0; l < layerCount; l++) {
    const w = Math.max(0, Number(weights[base + l] ?? 0));
    if (w > bestW) {
      secondId = bestId;
      secondW = bestW;
      bestId = l;
      bestW = w;
    } else if (w > secondW) {
      secondId = l;
      secondW = w;
    }
  }
  if (bestW <= 0) {
    data[o] = 255;
    data[o + 1] = 255;
    data[o + 2] = 0;
    data[o + 3] = 0;
    return;
  }
  const sum = bestW + Math.max(0, secondW);
  const blend = sum > 0 && secondW > 0 ? Math.round((secondW / sum) * 65535) : 0;
  data[o] = bestId;
  data[o + 1] = blend === 0 ? bestId : secondId;
  data[o + 2] = blend >>> 8;
  data[o + 3] = blend & 255;
}

function fillSectionIdWeightBytes(
  data: Uint8Array,
  weights: Float32Array,
  layerCount: number,
  totalCols: number,
  totalRows: number,
  secColStart: number,
  secRowStart: number,
  secCols: number,
  secRows: number,
): void {
  for (let rz = 0; rz < secRows; rz++) {
    const gz = Math.min(totalRows - 1, secRowStart + rz);
    for (let rx = 0; rx < secCols; rx++) {
      const gx = Math.min(totalCols - 1, secColStart + rx);
      const gi = gz * totalCols + gx;
      const o = (rz * secCols + rx) * 4;
      if (layerCount === 0 || weights.length < (gi + 1) * layerCount) {
        data[o] = 255;
        data[o + 1] = 255;
        data[o + 2] = 0;
        data[o + 3] = 0;
      } else {
        writeTopTwoLayerIdTexel(data, o, weights, gi * layerCount, layerCount);
      }
    }
  }
}

function writeFourSlotWeightTexel(
  data: Uint8Array,
  o: number,
  weights: Float32Array,
  base: number,
  layerCount: number,
  activeLayers: readonly number[],
): void {
  let sum = 0;
  let [w0, w1, w2, w3] = [0, 0, 0, 0];
  for (let slot = 0; slot < 4; slot++) {
    const layerIdx = activeLayers[slot] ?? -1;
    const w =
      layerIdx >= 0 && layerIdx < layerCount ? Math.max(0, Number(weights[base + layerIdx])) : 0;
    if (slot === 0) w0 = w;
    else if (slot === 1) w1 = w;
    else if (slot === 2) w2 = w;
    else w3 = w;
    sum += w;
  }
  if (sum <= 1e-5) return;
  const inv = 255 / sum;
  data[o] = Math.round(Math.min(255, w0 * inv));
  data[o + 1] = Math.round(Math.min(255, w1 * inv));
  data[o + 2] = Math.round(Math.min(255, w2 * inv));
  data[o + 3] = Math.round(Math.min(255, w3 * inv));
}

function fillSectionFourSlotWeightBytes(
  data: Uint8Array,
  weights: Float32Array,
  layerCount: number,
  totalCols: number,
  totalRows: number,
  secColStart: number,
  secRowStart: number,
  secCols: number,
  secRows: number,
  activeLayers: readonly number[],
): void {
  for (let rz = 0; rz < secRows; rz++) {
    const gz = Math.min(totalRows - 1, secRowStart + rz);
    for (let rx = 0; rx < secCols; rx++) {
      const gx = Math.min(totalCols - 1, secColStart + rx);
      const gi = gz * totalCols + gx;
      const o = (rz * secCols + rx) * 4;
      if (layerCount === 0 || weights.length < (gi + 1) * layerCount) {
        data[o] = 255;
      } else {
        writeFourSlotWeightTexel(data, o, weights, gi * layerCount, layerCount, activeLayers);
      }
    }
  }
}

function buildSectionWeightBytes(
  registry: AssetRegistryLike,
  asset: TerrainAsset,
  sectionIndex: number,
  secColStart: number,
  secRowStart: number,
  secCols: number,
  secRows: number,
  activeLayers: readonly number[],
  isIds: boolean,
): Uint8Array {
  const section = asset.sections?.[sectionIndex];
  const cookedHandle =
    section !== undefined && section.weightTexture !== undefined
      ? extractTexHandle(registry, section.weightTexture)
      : undefined;
  if (cookedHandle !== undefined) {
    const cookedTex = readAssetSnapshot<TextureAsset>(registry, cookedHandle);
    if (
      cookedTex !== undefined &&
      cookedTex.kind === 'texture' &&
      cookedTex.data.byteLength >= secCols * secRows * 4
    ) {
      return cookedTex.data.subarray(0, secCols * secRows * 4);
    }
  }

  const totalCols = Math.max(2, asset.columns | 0);
  const totalRows = Math.max(2, asset.rows | 0);
  const layerCount = Math.max(0, asset.layers.length);
  const weights = asset.weights;
  const data = new Uint8Array(secCols * secRows * 4);

  if (isIds) {
    fillSectionIdWeightBytes(
      data,
      weights,
      layerCount,
      totalCols,
      totalRows,
      secColStart,
      secRowStart,
      secCols,
      secRows,
    );
    return data;
  }

  fillSectionFourSlotWeightBytes(
    data,
    weights,
    layerCount,
    totalCols,
    totalRows,
    secColStart,
    secRowStart,
    secCols,
    secRows,
    activeLayers,
  );
  return data;
}

function isIdentityWorldMat4(m: ArrayLike<number>): boolean {
  return (
    m[0] === 1 &&
    m[5] === 1 &&
    m[10] === 1 &&
    m[15] === 1 &&
    m[12] === 0 &&
    m[13] === 0 &&
    m[14] === 0 &&
    m[1] === 0 &&
    m[2] === 0 &&
    m[4] === 0 &&
    m[6] === 0 &&
    m[8] === 0 &&
    m[9] === 0
  );
}

function readEntityTranslation(world: World, entity: number): readonly [number, number, number] {
  const gt = world.get(entity, TERRAIN_HOOKS.GlobalTransform);
  if (gt.ok && gt.value.world.length >= 16 && !isIdentityWorldMat4(gt.value.world)) {
    return [gt.value.world[12] ?? 0, gt.value.world[13] ?? 0, gt.value.world[14] ?? 0];
  }
  const tr = world.get(entity, TERRAIN_HOOKS.Transform);
  if (tr.ok) {
    return [tr.value.pos[0] ?? 0, tr.value.pos[1] ?? 0, tr.value.pos[2] ?? 0];
  }
  if (gt.ok && gt.value.world.length >= 16) {
    return [gt.value.world[12] ?? 0, gt.value.world[13] ?? 0, gt.value.world[14] ?? 0];
  }
  return [0, 0, 0];
}

function extractSectionHeightBytes(
  registry: AssetRegistryLike,
  asset: TerrainAsset,
  sectionIndex: number,
  atlas: { readonly tileColumns: number; readonly tileRows: number },
): Uint8Array {
  const n = asset.subsectionVertices;
  const totalBytes = TERRAIN_HOOKS.terrainHeightMipOffset(n, n, Math.log2(n) + 1);
  const heights = new Uint8Array(totalBytes);
  const section = asset.sections?.[sectionIndex];
  const texHandle =
    section !== undefined && typeof section.heightTexture === 'number'
      ? (section.heightTexture as unknown as AssetHandle)
      : undefined;
  const tex =
    texHandle !== undefined ? readAssetSnapshot<TextureAsset>(registry, texHandle) : undefined;
  if (tex !== undefined && tex.kind === 'texture' && tex.data.byteLength > 0) {
    let sourceOffset = 0;
    let targetOffset = 0;
    for (let size = n; size >= 1; size /= 2) {
      const width = atlas.tileColumns * size;
      const x = (sectionIndex % atlas.tileColumns) * size;
      const z = Math.floor(sectionIndex / atlas.tileColumns) * size;
      for (let row = 0; row < size; row++) {
        const offset = sourceOffset + ((z + row) * width + x) * 4;
        if (offset + size * 4 <= tex.data.byteLength) {
          heights.set(tex.data.subarray(offset, offset + size * 4), targetOffset + row * size * 4);
        }
      }
      sourceOffset += width * atlas.tileRows * size * 4;
      targetOffset += size * size * 4;
    }
    return heights;
  }
  const view = new DataView(heights.buffer, heights.byteOffset, n * n * 4);
  const secX = Math.round((section?.x ?? 0) / asset.spacing);
  const secZ = Math.round((section?.z ?? 0) / asset.spacing);
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) {
      const gx = Math.max(0, Math.min(asset.columns - 1, secX + ix));
      const gz = Math.max(0, Math.min(asset.rows - 1, secZ + iz));
      view.setFloat32((iz * n + ix) * 4, asset.heights[gz * asset.columns + gx] ?? 0, true);
    }
  }
  return heights;
}

/**
 * Extracts submitted terrain section geometry facts from an ECS `World` for
 * `createTerrainReceiptOwner` so `querySubmittedTerrainHeight(receipt, request)` works on
 * `KernelRenderHost`.
 */
export function collectSubmittedTerrainSections(world: World): readonly SubmittedTerrainSection[] {
  const registry = getWorldAssetRegistry(world);
  if (registry === undefined) return [];
  const terrainComp = world.components.resolve(TERRAIN_HOOKS.Terrain.name) ?? TERRAIN_HOOKS.Terrain;
  const q = world.query({ read: [terrainComp] });
  if (!q.ok) return [];
  const out: SubmittedTerrainSection[] = [];
  q.value.forEach((row) => {
    const comp = row.get(terrainComp);
    const handle = comp.asset as unknown as AssetHandle;
    const revRes = registry.revision(handle);
    if (!revRes.ok) return;
    const asset = readAssetSnapshot<TerrainAsset>(registry, handle);
    if (asset === undefined || asset.kind !== 'terrain') return;
    const translation = readEntityTranslation(world, row.entity);
    const atlas = TERRAIN_HOOKS.terrainHeightAtlas(asset);
    const width = (asset.subsectionVertices - 1) * asset.spacing;
    const assetSections = asset.sections ?? [];
    for (let i = 0; i < assetSections.length; i++) {
      const section = assetSections[i];
      if (section === undefined) continue;
      out.push({
        entity: row.entity,
        section: i,
        asset: Number(handle),
        version: revRes.value,
        sectionOrigin: [section.x, section.z],
        translation,
        surface: {
          vertices: asset.subsectionVertices,
          width,
          lod: 0,
          neighbors: [0, 0, 0, 0],
          textureWidth: asset.subsectionVertices,
          textureHeight: asset.subsectionVertices,
          sectionIndex: 0,
          heights: extractSectionHeightBytes(registry, asset, i, atlas),
        },
      });
    }
  });
  return out;
}

interface TrackedTerrainSection {
  readonly sectionIndex: number;
  readonly colStart: number;
  readonly rowStart: number;
  readonly cols: number;
  readonly rows: number;
  readonly meshKey: KernelResourceKey;
  readonly materialKey: KernelResourceKey;
  readonly weightTexKey: KernelResourceKey;
  readonly fallbackBaseColor?: readonly [number, number, number, number] | undefined;
  readonly lodMeshKeys: Map<string, KernelResourceKey>;
}

interface TrackedTerrainDraw {
  meshKey: KernelResourceKey;
  readonly currModel: Float32Array;
  readonly prevModel: Float32Array;
  moved: boolean;
  meshChanged: boolean;
}

interface TrackedTerrainAsset {
  readonly keyNum: number;
  readonly meshRev: number;
  readonly maxLod: number;
  readonly stateKey: string;
  dynamicSig: string;
  readonly detailTexKey: KernelResourceKey;
  readonly sections: readonly TrackedTerrainSection[];
}

interface PortableLayerTexSample {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  readonly srgb: boolean;
}

interface PortableLayerDescriptor {
  readonly freq: number;
  readonly triplanar: boolean;
  readonly macroFreq: number;
  readonly macroVariation: number;
  readonly isAlpha: boolean;
  readonly baseRgb: readonly [number, number, number];
  readonly emissiveRgb: readonly [number, number, number];
  readonly colorTex: PortableLayerTexSample | undefined;
  readonly emissiveTex: PortableLayerTexSample | undefined;
  readonly meanLuma: number;
}

function readPortableLayerTex(
  registry: AssetRegistryLike,
  val: unknown,
): PortableLayerTexSample | undefined {
  const handle = extractTexHandle(registry, val);
  if (handle === undefined) return undefined;
  const tex = readAssetSnapshot<TextureAsset>(registry, handle);
  if (tex === undefined || tex.kind !== 'texture' || tex.data.byteLength < 4) return undefined;
  const shape = (
    tex as {
      readonly shape?: { readonly extent?: { readonly width: number; readonly height: number } };
    }
  ).shape;
  const width = shape?.extent?.width ?? (tex as { readonly width?: number }).width ?? 0;
  const height = shape?.extent?.height ?? (tex as { readonly height?: number }).height ?? 0;
  if (width <= 0 || height <= 0 || tex.data.byteLength < width * height * 4) return undefined;
  return { width, height, data: tex.data, srgb: tex.colorSpace === 'srgb' };
}

function samplePortableTexRgb(
  tex: PortableLayerTexSample | undefined,
  u: number,
  v: number,
): readonly [number, number, number] {
  if (tex === undefined) return [1, 1, 1];
  const fu = ((u % 1) + 1) % 1;
  const fv = ((v % 1) + 1) % 1;
  const ix = Math.min(tex.width - 1, Math.floor(fu * tex.width));
  const iy = Math.min(tex.height - 1, Math.floor(fv * tex.height));
  const off = (iy * tex.width + ix) * 4;
  let r = (tex.data[off] ?? 255) / 255;
  let g = (tex.data[off + 1] ?? 255) / 255;
  let b = (tex.data[off + 2] ?? 255) / 255;
  if (tex.srgb) {
    r = r <= 0.04045 ? r / 12.92 : ((r + 0.055) / 1.055) ** 2.4;
    g = g <= 0.04045 ? g / 12.92 : ((g + 0.055) / 1.055) ** 2.4;
    b = b <= 0.04045 ? b / 12.92 : ((b + 0.055) / 1.055) ** 2.4;
  }
  return [r, g, b];
}

function estimatePortableTexMeanLuma(tex: PortableLayerTexSample | undefined): number {
  if (tex === undefined) return 1;
  let sum = 0;
  for (let iy = 0; iy < 4; iy++) {
    for (let ix = 0; ix < 4; ix++) {
      const [r, g, b] = samplePortableTexRgb(tex, (ix + 0.5) * 0.25, (iy + 0.5) * 0.25);
      sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
  }
  return Math.max(0.04, sum / 16);
}

function portableSurfaceNormal(
  heights: Float32Array,
  cols: number,
  rows: number,
  x: number,
  z: number,
  spacing: number,
): readonly [number, number, number] {
  const xm = Math.max(0, x - 1);
  const xp = Math.min(cols - 1, x + 1);
  const zm = Math.max(0, z - 1);
  const zp = Math.min(rows - 1, z + 1);
  const dhx =
    ((heights[z * cols + xp] ?? 0) - (heights[z * cols + xm] ?? 0)) / Math.max(1, xp - xm);
  const dhz =
    ((heights[zp * cols + x] ?? 0) - (heights[zm * cols + x] ?? 0)) / Math.max(1, zp - zm);
  const nx = -dhx;
  const ny = Math.max(1e-4, spacing);
  const nz = -dhz;
  const inv = 1 / Math.hypot(nx, ny, nz);
  return [nx * inv, ny * inv, nz * inv];
}

function samplePortableLayerUv(
  layer: PortableLayerDescriptor,
  mx: number,
  my: number,
  mz: number,
  nx: number,
  ny: number,
  nz: number,
): readonly [number, number] {
  if (layer.triplanar && Math.abs(ny) < 0.72) {
    return Math.abs(nx) >= Math.abs(nz) ? [mz, -my] : [mx, -my];
  }
  return [mx, mz];
}

function accumulatePortableTerrainTexel(
  asset: TerrainAsset,
  sampleIdx: number,
  mx: number,
  my: number,
  mz: number,
  nx: number,
  ny: number,
  nz: number,
  layers: readonly PortableLayerDescriptor[],
): readonly [number, number, number, number, number, number] {
  const n = layers.length;
  const baseOff = sampleIdx * n;
  const hasWeights = n > 0 && asset.weights.length >= baseOff + n;
  let [ar, ag, ab, er, eg, eb] = [0, 0, 0, 0, 0, 0];
  let wSum = 0;
  for (let l = 0; l < n; l++) {
    const desc = layers[l];
    if (desc === undefined) continue;
    const rawW = hasWeights ? Math.max(0, asset.weights[baseOff + l] ?? 0) : l === 0 ? 1 : 0;
    if (rawW <= 1e-5) continue;
    const [u, v] = samplePortableLayerUv(desc, mx, my, mz, nx, ny, nz);
    const [tr, tg, tb] = samplePortableTexRgb(desc.colorTex, u * desc.freq, v * desc.freq);
    let cr = tr * desc.baseRgb[0];
    let cg = tg * desc.baseRgb[1];
    let cb = tb * desc.baseRgb[2];
    if (desc.macroFreq > 0 && desc.macroVariation > 0 && desc.colorTex !== undefined) {
      const [mr, mg, mb] = samplePortableTexRgb(
        desc.colorTex,
        (u + 17.31) * desc.macroFreq,
        (v + 29.53) * desc.macroFreq,
      );
      const ratio = Math.max(
        0.55,
        Math.min(1.45, (0.2126 * mr + 0.7152 * mg + 0.0722 * mb) / desc.meanLuma),
      );
      const gain = 1 + (ratio - 1) * desc.macroVariation * 0.85;
      cr = Math.min(1, cr * gain);
      cg = Math.min(1, cg * gain);
      cb = Math.min(1, cb * gain);
    }
    const [etr, etg, etb] =
      desc.emissiveTex !== undefined
        ? samplePortableTexRgb(desc.emissiveTex, u * desc.freq, v * desc.freq)
        : [1, 1, 1];
    const ler = etr * desc.emissiveRgb[0];
    const leg = etg * desc.emissiveRgb[1];
    const leb = etb * desc.emissiveRgb[2];
    if (desc.isAlpha) {
      const keep = 1 - rawW;
      ar = ar * keep + cr * rawW;
      ag = ag * keep + cg * rawW;
      ab = ab * keep + cb * rawW;
      er = er * keep + ler * rawW;
      eg = eg * keep + leg * rawW;
      eb = eb * keep + leb * rawW;
    } else {
      ar += cr * rawW;
      ag += cg * rawW;
      ab += cb * rawW;
      er += ler * rawW;
      eg += leg * rawW;
      eb += leb * rawW;
      wSum += rawW;
    }
  }
  if (wSum <= 1e-5 && n > 0 && ar + ag + ab === 0) return [0.45, 0.5, 0.35, 0, 0, 0];
  return [ar, ag, ab, er, eg, eb];
}

function buildPortableTerrainTextures(
  asset: TerrainAsset,
  layers: readonly PortableLayerDescriptor[],
): {
  readonly width: number;
  readonly height: number;
  readonly albedoData: Uint8Array;
  readonly emissiveData: Uint8Array;
  readonly emissiveScale: number;
} {
  const cols = Math.max(2, asset.columns | 0);
  const rows = Math.max(2, asset.rows | 0);
  const width = cols;
  const height = rows;
  const albedoFloat = new Float32Array(width * height * 3);
  const emissiveFloat = new Float32Array(width * height * 3);
  let maxEmissive = 0;
  for (let z = 0; z < height; z++) {
    for (let x = 0; x < width; x++) {
      const idx = z * width + x;
      const mx = x * asset.spacing;
      const my = asset.heights[idx] ?? 0;
      const mz = z * asset.spacing;
      const [nx, ny, nz] = portableSurfaceNormal(asset.heights, cols, rows, x, z, asset.spacing);
      const [ar, ag, ab, er, eg, eb] = accumulatePortableTerrainTexel(
        asset,
        idx,
        mx,
        my,
        mz,
        nx,
        ny,
        nz,
        layers,
      );
      const pOff = idx * 3;
      albedoFloat[pOff] = ar;
      albedoFloat[pOff + 1] = ag;
      albedoFloat[pOff + 2] = ab;
      emissiveFloat[pOff] = er;
      emissiveFloat[pOff + 1] = eg;
      emissiveFloat[pOff + 2] = eb;
      if (er > maxEmissive) maxEmissive = er;
      if (eg > maxEmissive) maxEmissive = eg;
      if (eb > maxEmissive) maxEmissive = eb;
    }
  }
  const emissiveScale = maxEmissive > 1e-6 ? maxEmissive : 0;
  const invEm = emissiveScale > 0 ? 1 / emissiveScale : 0;
  const albedoData = new Uint8Array(width * height * 4);
  const emissiveData = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const pOff = i * 3;
    const o = i * 4;
    albedoData[o] = Math.round(Math.max(0, Math.min(1, albedoFloat[pOff] ?? 0)) * 255);
    albedoData[o + 1] = Math.round(Math.max(0, Math.min(1, albedoFloat[pOff + 1] ?? 0)) * 255);
    albedoData[o + 2] = Math.round(Math.max(0, Math.min(1, albedoFloat[pOff + 2] ?? 0)) * 255);
    albedoData[o + 3] = 255;
    emissiveData[o] = Math.round(
      Math.max(0, Math.min(1, (emissiveFloat[pOff] ?? 0) * invEm)) * 255,
    );
    emissiveData[o + 1] = Math.round(
      Math.max(0, Math.min(1, (emissiveFloat[pOff + 1] ?? 0) * invEm)) * 255,
    );
    emissiveData[o + 2] = Math.round(
      Math.max(0, Math.min(1, (emissiveFloat[pOff + 2] ?? 0) * invEm)) * 255,
    );
    emissiveData[o + 3] = 255;
  }
  return { width, height, albedoData, emissiveData, emissiveScale };
}

/**
 * Synchronizes ECS `Terrain` entities onto `KernelSceneSource` using GPU-baked `rgba16float`
 * `2d-array` layer textures (`KernelTerrainLayerBaker`) supporting >4 layers, weight-detail maps,
 * height-blended layers, and material-ID surfaces with dirty-only plane rebaking.
 */
function resolveTerrainLayerNormalScale(
  rawNs: unknown,
  hasNormalMap: boolean,
): readonly [number, number] {
  if (!hasNormalMap) return [0, 0];
  if (typeof rawNs === 'number') return [rawNs, rawNs];
  if (Array.isArray(rawNs)) {
    const nx = typeof rawNs[0] === 'number' ? Number(rawNs[0]) : 1;
    const ny = typeof rawNs[1] === 'number' ? Number(rawNs[1]) : nx;
    return [nx, ny];
  }
  return [1, 1];
}

function packTerrainLayerBakeScalars(
  layerIndex: number,
  linVals: Readonly<Record<string, unknown>>,
  hasBaseImg: boolean,
  hasNormImg: boolean,
): Float32Array {
  const bc = linVals.baseColor;
  const fallbackRgb = DEFAULT_LAYER_PALETTE[layerIndex % DEFAULT_LAYER_PALETTE.length] ?? [
    0.45, 0.5, 0.35,
  ];
  const baseRgba: readonly [number, number, number, number] =
    Array.isArray(bc) && bc.length >= 3
      ? [Number(bc[0] ?? 1), Number(bc[1] ?? 1), Number(bc[2] ?? 1), Number(bc[3] ?? 1)]
      : hasBaseImg
        ? [1, 1, 1, 1]
        : [fallbackRgb[0], fallbackRgb[1], fallbackRgb[2], 1];
  const em = linVals.emissive;
  const emInt = typeof linVals.emissiveIntensity === 'number' ? linVals.emissiveIntensity : 0;
  const emRgb: readonly [number, number, number] =
    Array.isArray(em) && em.length >= 3
      ? [Number(em[0]) * emInt, Number(em[1]) * emInt, Number(em[2]) * emInt]
      : [0, 0, 0];
  const [nsX, nsY] = resolveTerrainLayerNormalScale(linVals.normalScale, hasNormImg);
  const values = new Float32Array(20);
  values.set(baseRgba, 0);
  values.set(emRgb, 4);
  values[8] = nsX;
  values[9] = nsY;
  values[10] = typeof linVals.roughness === 'number' ? linVals.roughness : 0.85;
  values[11] = typeof linVals.metallic === 'number' ? linVals.metallic : 0;
  values[12] = typeof linVals.occlusionStrength === 'number' ? linVals.occlusionStrength : 1;
  return values;
}

function resolvePortableLayerLinearValues(
  registry: AssetRegistryLike,
  layer: TerrainAsset['layers'][number] | undefined,
) {
  if (layer === undefined) return { rev: '0', vals: undefined };
  const resolved = resolveMaterialWithParent(registry, layer.material);
  const mat = resolved.asset;
  const vals =
    mat !== undefined && mat.values !== undefined
      ? (materialValuesToLinearRuntime(
          mat.values as Readonly<Record<string, MaterialValue>>,
          mat.parameters ?? [],
          mat.colorSpace,
        ) as Record<string, unknown>)
      : undefined;
  return { rev: resolved.rev, vals };
}

function resolvePortableLayerColors(
  vals: Record<string, unknown> | undefined,
  i: number,
  hasBaseTex: boolean,
): {
  readonly baseRgb: readonly [number, number, number];
  readonly emissiveRgb: readonly [number, number, number];
} {
  const bc = vals?.baseColor;
  const fallbackRgb = DEFAULT_LAYER_PALETTE[i % DEFAULT_LAYER_PALETTE.length] ?? [0.45, 0.5, 0.35];
  const baseRgb: readonly [number, number, number] =
    Array.isArray(bc) && bc.length >= 3
      ? [Number(bc[0]), Number(bc[1]), Number(bc[2])]
      : hasBaseTex
        ? [1, 1, 1]
        : [fallbackRgb[0], fallbackRgb[1], fallbackRgb[2]];
  const em = vals?.emissive;
  const emInt = typeof vals?.emissiveIntensity === 'number' ? vals.emissiveIntensity : 1;
  const emissiveRgb: readonly [number, number, number] =
    Array.isArray(em) && em.length >= 3
      ? [Number(em[0]) * emInt, Number(em[1]) * emInt, Number(em[2]) * emInt]
      : [0, 0, 0];
  return { baseRgb, emissiveRgb };
}

function buildPortableTerrainLayerDescriptor(
  registry: AssetRegistryLike,
  layer: TerrainAsset['layers'][number] | undefined,
  i: number,
  defaultPeriod: number,
  revParts: string[],
): PortableLayerDescriptor {
  const period =
    layer !== undefined && typeof layer.period === 'number' && layer.period > 0
      ? layer.period
      : defaultPeriod;
  const { rev, vals } = resolvePortableLayerLinearValues(registry, layer);
  const baseHandle = extractTexHandle(registry, vals?.baseColorTexture);
  const baseRev = baseHandle !== undefined ? registry.revision(baseHandle) : undefined;
  const emTexHandle = extractTexHandle(registry, vals?.emissiveTexture);
  const emTexRev = emTexHandle !== undefined ? registry.revision(emTexHandle) : undefined;
  const colorTex = readPortableLayerTex(registry, vals?.baseColorTexture);
  const emissiveTex = readPortableLayerTex(registry, vals?.emissiveTexture);
  const { baseRgb, emissiveRgb } = resolvePortableLayerColors(vals, i, baseHandle !== undefined);
  const macroPeriod =
    layer !== undefined && typeof layer.macroPeriod === 'number' && layer.macroPeriod > 0
      ? layer.macroPeriod
      : 0;
  const macroVariation = macroPeriod > 0 ? (layer?.macroVariation ?? 0) : 0;
  revParts.push(
    `${rev}:${baseRev?.ok ? baseRev.value : 0}:${emTexRev?.ok ? emTexRev.value : 0}:${period}:${layer?.projection ?? 'p'}:${macroPeriod}:${macroVariation}`,
  );
  return {
    freq: 1 / period,
    triplanar: layer?.projection === 'triplanar',
    macroFreq: macroPeriod > 0 ? 1 / macroPeriod : 0,
    macroVariation,
    isAlpha: layer?.blend === 'alpha',
    baseRgb,
    emissiveRgb,
    colorTex,
    emissiveTex,
    meanLuma: estimatePortableTexMeanLuma(colorTex),
  };
}

function buildTerrainAssetSectionSpecs(asset: TerrainAsset) {
  const totalCols = Math.max(2, asset.columns | 0);
  const totalRows = Math.max(2, asset.rows | 0);
  const subVerts = Math.max(2, asset.subsectionVertices | 0);
  const fallbackActive = asset.layers.map((_, idx) => idx).slice(0, 4);
  const assetSections = asset.sections ?? [];
  if (assetSections.length <= 1) {
    const sec0 = assetSections[0];
    return [
      {
        sectionIndex: 0,
        colStart: 0,
        rowStart: 0,
        cols: totalCols,
        rows: totalRows,
        activeLayers:
          sec0 !== undefined && sec0.activeLayers.length > 0 ? sec0.activeLayers : fallbackActive,
      },
    ];
  }
  const specs: {
    readonly sectionIndex: number;
    readonly colStart: number;
    readonly rowStart: number;
    readonly cols: number;
    readonly rows: number;
    readonly activeLayers: readonly number[];
  }[] = [];
  for (let i = 0; i < assetSections.length; i++) {
    const sec = assetSections[i];
    if (sec === undefined) continue;
    const colStart = Math.max(0, Math.round(sec.x / Math.max(1e-6, asset.spacing)));
    const rowStart = Math.max(0, Math.round(sec.z / Math.max(1e-6, asset.spacing)));
    specs.push({
      sectionIndex: i,
      colStart,
      rowStart,
      cols: Math.min(subVerts, totalCols - colStart),
      rows: Math.min(subVerts, totalRows - rowStart),
      activeLayers: sec.activeLayers.length > 0 ? sec.activeLayers : fallbackActive,
    });
  }
  return specs;
}

function layerProjectionExtra(
  layer: TerrainAsset['layers'][number] | undefined,
): readonly [number, number, number] {
  if (layer === undefined) return [0, 0, 0];
  const tri = layer.projection === 'triplanar' ? (layer.triplanarSharpness ?? 4) : 0;
  const hasMacro = typeof layer.macroPeriod === 'number' && layer.macroPeriod > 0;
  const mFreq = hasMacro ? 1 / (layer.macroPeriod as number) : 0;
  const mStr = hasMacro ? (layer.macroVariation ?? 0) : 0;
  return [tri, mFreq, mStr];
}

function packTerrainIdsExtraParams(
  asset: TerrainAsset,
  defaultPeriod: number,
  detail: { readonly period: number; readonly strength: number; readonly enabled: boolean },
  extra: Float32Array,
): Float32Array {
  const l0 = asset.layers[0];
  const firstPeriod =
    l0 !== undefined && typeof l0.period === 'number' && l0.period > 0 ? l0.period : defaultPeriod;
  let triSharp = 0;
  let triLo = 0;
  let triHi = 0;
  let mFreq = 0;
  let mStr = 0;
  let macLo = 0;
  let macHi = 0;
  let heightLo = 0;
  let heightHi = 0;
  for (let i = 0; i < asset.layers.length && i < 32; i++) {
    const layer = asset.layers[i];
    if (layer?.blend === 'height') {
      if (i < 16) heightLo |= 1 << i;
      else heightHi |= 1 << (i - 16);
    }
    const [tri, mf, ms] = layerProjectionExtra(layer);
    if (tri > 0) {
      if (triSharp === 0) triSharp = tri;
      if (i < 16) triLo |= 1 << i;
      else triHi |= 1 << (i - 16);
    }
    if (mf > 0 && ms > 0) {
      if (mFreq === 0) {
        mFreq = mf;
        mStr = ms;
      }
      if (i < 16) macLo |= 1 << i;
      else macHi |= 1 << (i - 16);
    }
  }
  extra.fill(1 / firstPeriod, 0, 4);
  extra[4] = heightLo;
  extra[5] = heightHi;
  extra[12] = 1 / detail.period;
  extra[13] = detail.strength;
  extra[14] = detail.enabled ? 1 : 0;
  extra[16] = triSharp;
  extra[17] = triLo;
  extra[18] = triHi;
  extra[20] = mFreq;
  extra[21] = macLo;
  extra[22] = macHi;
  extra[24] = mStr;
  return extra;
}

function packTerrainSectionExtraParams(
  asset: TerrainAsset,
  activeLayers: readonly number[],
  isIds: boolean,
  defaultPeriod: number,
  detail: { readonly period: number; readonly strength: number; readonly enabled: boolean },
  lastMip: number,
  uniformTimeSeconds: number,
): Float32Array {
  const extra = new Float32Array(TERRAIN_BAKED_EXTRA_VEC4_COUNT * 4);
  if (isIds) {
    packTerrainIdsExtraParams(asset, defaultPeriod, detail, extra);
  } else {
    for (let slot = 0; slot < 4; slot++) {
      const authorIdx = activeLayers[slot] ?? -1;
      const layer = authorIdx >= 0 ? asset.layers[authorIdx] : undefined;
      const period =
        layer !== undefined && typeof layer.period === 'number' && layer.period > 0
          ? layer.period
          : defaultPeriod;
      const [tri, mFreq, mStr] = layerProjectionExtra(layer);
      extra[slot] = 1 / period;
      extra[4 + slot] = layer?.blend === 'height' ? 1 : layer?.blend === 'alpha' ? 2 : 0;
      extra[8 + slot] = authorIdx;
      extra[16 + slot] = tri;
      extra[20 + slot] = mFreq;
      extra[24 + slot] = mStr;
    }
    extra[12] = 1 / detail.period;
    extra[13] = detail.strength;
    extra[14] = detail.enabled ? 1 : 0;
  }
  extra[28] = Math.max(0, lastMip);
  extra[29] = Number.isFinite(uniformTimeSeconds) ? uniformTimeSeconds : 0;
  const sp = asset.surfaceParams;
  if (sp !== undefined) {
    extra[32] = sp[0];
    extra[33] = sp[1];
    extra[34] = sp[2];
    extra[35] = sp[3];
  }
  return extra;
}

function buildTerrainLayerPeriodSig(asset: TerrainAsset, defaultPeriod: number): string {
  return asset.layers
    .map(
      (l) =>
        `${l.blend}:${l.period ?? defaultPeriod}:${l.projection ?? 'p'}:${l.triplanarSharpness ?? 4}:${l.macroPeriod ?? 0}:${l.macroVariation ?? 0}`,
    )
    .join(',');
}

function resolveTerrainSectionResourceKeys(
  keyNum: number,
  secIdx: number,
  rev: number,
  meshChanged: boolean,
  prevSec: TrackedTerrainSection | undefined,
): { readonly meshKey: KernelResourceKey; readonly weightTexKey: KernelResourceKey } {
  const defMesh = `ecs:terrain:${keyNum}:s${secIdx}:${rev}`;
  const defWeight = `ecs.terrain:weights:${keyNum}:s${secIdx}:${rev}`;
  return {
    meshKey: meshChanged ? defMesh : (prevSec?.meshKey ?? defMesh),
    weightTexKey: meshChanged ? defWeight : (prevSec?.weightTexKey ?? defWeight),
  };
}

const TERRAIN_CARD_SHADER_OPTS = {
  colorFormats: ['rgba8unorm', 'rgba8unorm', 'rgba16float'] as const,
  colorTargets: [
    { format: 'rgba8unorm' as const, blendMode: 'none' as const },
    { format: 'rgba8unorm' as const, blendMode: 'none' as const },
    { format: 'rgba16float' as const, blendMode: 'none' as const },
  ],
  depthStencil: {
    format: 'depth32float' as const,
    depthWriteEnabled: true,
    depthCompare: 'greater' as const,
  },
  sampleCount: 1 as const,
  lazy: true,
  customMaterialLayout: TERRAIN_BAKED_CUSTOM_LAYOUT,
};

function computeTerrainFallbackBaseColor(
  layerInputs: readonly TerrainBakeLayerInput[],
  activeLayers: readonly number[],
): readonly [number, number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  const indices = activeLayers.length > 0 ? activeLayers : layerInputs.map((l) => l.index);
  for (const idx of indices) {
    const input = layerInputs[idx];
    if (input === undefined) continue;
    r += input.values[0] ?? 0.42;
    g += input.values[1] ?? 0.48;
    b += input.values[2] ?? 0.32;
    count += 1;
  }
  if (count === 0) return [0.42, 0.48, 0.32, 1];
  return [r / count, g / count, b / count, 1];
}

export class EcsTerrainSync {
  private readonly source: KernelSceneSource;
  private readonly supportsScene4Bgl: boolean;
  private readonly useGpuTerrain: boolean;
  private readonly baker: KernelTerrainLayerBaker | undefined;
  private readonly assetsByHandle = new Map<number, TrackedTerrainAsset>();
  private readonly decodedKtx2 = new Map<number, DecodedTerrainKtx2>();
  private readonly pendingKtx2 = new Set<string>();
  private readonly placeholderEncodedTextures = new Set<number>();
  private readonly uploadedDetailRevs = new Map<number, string>();
  private readonly customSurfaceShaderKeys = new Set<string>();
  private readonly activeSyntheticIds = new Set<number>();
  private readonly sectionSynthIds = new Map<string, number>();
  private nextSyntheticId = TERRAIN_ENTITY_BASE;
  private readonly activeDraws = new Map<number, TrackedTerrainDraw>();
  private readonly entitySigs = new Map<number, string>();
  private readonly warnedCoarseLod0Entities = new Set<number>();
  private shadersRegistered = false;

  constructor(
    source: KernelSceneSource,
    bakeHost?: TerrainLayerBakeHostAdapter,
    supportsScene4Bgl = true,
  ) {
    this.source = source;
    this.supportsScene4Bgl = supportsScene4Bgl;
    this.useGpuTerrain =
      bakeHost !== undefined &&
      (supportsScene4Bgl ||
        (bakeHost.rgba16floatRenderable !== false && bakeHost.float16Filterable !== false));
    this.baker =
      this.useGpuTerrain && bakeHost !== undefined
        ? new KernelTerrainLayerBaker(bakeHost)
        : undefined;
  }

  get gpuTerrainActive(): boolean {
    return this.useGpuTerrain;
  }

  private forwardExtrasEnabled(): boolean {
    return (
      (this.source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras !== false
    );
  }

  private registerTerrainDeferredGbufferVariant(
    mode: 'weights' | 'ids',
    shaderKey: string,
    compact: boolean,
    surfaceWgsl?: string,
  ): boolean {
    const build = (withTemporal: boolean) =>
      mode === 'ids'
        ? buildTerrainBakedIdsDeferredGbufferShader(compact, withTemporal, surfaceWgsl)
        : buildTerrainBakedWeightsDeferredGbufferShader(compact, withTemporal, surfaceWgsl);
    const fragmentEntryPoint = compact ? 'fs_gbuffer_compact' : 'fs_gbuffer';
    const baseColors: readonly GPUTextureFormat[] = compact
      ? ['rgba16float', 'r32uint', 'r32uint', 'r32uint', 'r32uint']
      : ['rgba16float', 'rg32uint', 'r32uint', 'r32uint', 'r32uint', 'rg32uint'];
    return this.source.registerCustomShader(shaderKey, build(false), {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint,
      colorFormats: [...baseColors],
      lazy: true,
      customMaterialLayout: TERRAIN_BAKED_CUSTOM_LAYOUT,
      temporalVariant: {
        key: `${shaderKey}:temporal`,
        build: () => ({
          code: build(true),
          options: {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint,
            layoutFamilyId: LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
            colorFormats: [...baseColors, 'rgba16float'],
            customMaterialLayout: TERRAIN_BAKED_CUSTOM_LAYOUT,
          },
        }),
      },
    }).ok;
  }

  private registerTerrainShaderPair(
    mode: 'weights' | 'ids',
    mainKey: string,
    cardKey: string,
    surfaceWgsl?: string,
    hash?: string,
  ): boolean {
    const forwardExtras = this.forwardExtrasEnabled();
    const mainCode = !this.supportsScene4Bgl
      ? ''
      : mode === 'ids'
        ? buildTerrainBakedIds4BglShader(forwardExtras, surfaceWgsl)
        : buildTerrainBakedWeights4BglShader(forwardExtras, surfaceWgsl);
    const regMain = this.source.registerCustomShader(mainKey, mainCode, {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      customMaterialLayout: TERRAIN_BAKED_CUSTOM_LAYOUT,
      uniformFallbackSurface: buildTerrainUniformFallbackSurfaceSpec(mode, surfaceWgsl, hash),
    });
    if (!regMain.ok) return false;
    if (!this.supportsScene4Bgl) return true;
    const cardCode =
      mode === 'ids'
        ? buildTerrainBakedIdsCardCaptureShader(surfaceWgsl)
        : buildTerrainBakedWeightsCardCaptureShader(surfaceWgsl);
    if (!this.source.registerCustomShader(cardKey, cardCode, TERRAIN_CARD_SHADER_OPTS).ok) {
      return false;
    }
    return (
      this.registerTerrainDeferredGbufferVariant(mode, `${mainKey}:gbuf`, false, surfaceWgsl) &&
      this.registerTerrainDeferredGbufferVariant(mode, `${mainKey}:gbuf:compact`, true, surfaceWgsl)
    );
  }

  private ensureShadersAndDefaults(): boolean {
    if (this.shadersRegistered) return true;
    const detailOk = this.source.ensureTexture({
      key: TERRAIN_DEFAULT_DETAIL_KEY,
      width: 1,
      height: 1,
      data: new Uint8Array([128, 128, 128, 128]),
      srgb: false,
    }).ok;
    const weightOk = this.source.ensureTexture({
      key: TERRAIN_DEFAULT_WEIGHT_KEY,
      width: 1,
      height: 1,
      data: new Uint8Array([255, 0, 0, 0]),
      srgb: false,
    }).ok;
    if (!detailOk || !weightOk) return false;

    if (this.useGpuTerrain) {
      if (
        !this.registerTerrainShaderPair(
          'weights',
          TERRAIN_WEIGHTS_SHADER_KEY,
          TERRAIN_WEIGHTS_CARD_SHADER_KEY,
        ) ||
        !this.registerTerrainShaderPair('ids', TERRAIN_IDS_SHADER_KEY, TERRAIN_IDS_CARD_SHADER_KEY)
      ) {
        return false;
      }
      if (this.supportsScene4Bgl) {
        const rtHitOpts = {
          computeEntryPoint: 'cs_eval_hit_surface',
          layoutFamilyId: 0,
          lazy: true,
        };
        const regWRtHit = this.source.registerCustomShader(
          TERRAIN_WEIGHTS_RT_HIT_EVAL_SHADER_KEY,
          buildTerrainBakedWeightsRtHitEvalWgsl(),
          { ...rtHitOpts, label: 'rt-hit-eval:terrain-weights' },
        );
        const regIdsRtHit = this.source.registerCustomShader(
          TERRAIN_IDS_RT_HIT_EVAL_SHADER_KEY,
          buildTerrainBakedIdsRtHitEvalWgsl(),
          { ...rtHitOpts, label: 'rt-hit-eval:terrain-ids' },
        );
        if (!regWRtHit.ok || !regIdsRtHit.ok) return false;
      }
    }
    this.shadersRegistered = true;
    return true;
  }

  private ensureCustomSurfaceShaders(
    isIds: boolean,
    surfaceWgsl: string | undefined,
  ): { readonly mainKey: string; readonly cardKey: string; readonly hash: string } | undefined {
    if (surfaceWgsl === undefined) {
      return {
        mainKey: isIds ? TERRAIN_IDS_SHADER_KEY : TERRAIN_WEIGHTS_SHADER_KEY,
        cardKey: isIds ? TERRAIN_IDS_CARD_SHADER_KEY : TERRAIN_WEIGHTS_CARD_SHADER_KEY,
        hash: 'std',
      };
    }
    const hash = hashTerrainSurfaceWgsl(surfaceWgsl);
    const mode = isIds ? 'ids' : 'weights';
    const mainKey = `${isIds ? TERRAIN_IDS_SHADER_KEY : TERRAIN_WEIGHTS_SHADER_KEY}:cs:${hash}`;
    const cardKey = `${isIds ? TERRAIN_IDS_CARD_SHADER_KEY : TERRAIN_WEIGHTS_CARD_SHADER_KEY}:cs:${hash}`;
    if (!this.customSurfaceShaderKeys.has(mainKey)) {
      if (!this.registerTerrainShaderPair(mode, mainKey, cardKey, surfaceWgsl, hash)) {
        return undefined;
      }
      this.customSurfaceShaderKeys.add(mainKey);
      if (this.supportsScene4Bgl) this.customSurfaceShaderKeys.add(cardKey);
    }
    return { mainKey, cardKey, hash };
  }

  private buildLayerBakeInputs(
    registry: AssetRegistryLike,
    asset: TerrainAsset,
  ): readonly TerrainBakeLayerInput[] {
    const inputs: TerrainBakeLayerInput[] = [];
    for (let i = 0; i < asset.layers.length; i++) {
      const layer = asset.layers[i];
      if (layer === undefined) continue;
      const resolved = resolveMaterialWithParent(registry, layer.material);
      const mat = resolved.asset;
      const rawVals = mat?.values ?? {};
      const linVals =
        mat !== undefined
          ? materialValuesToLinearRuntime(rawVals, mat.parameters ?? [], mat.colorSpace)
          : rawVals;

      const baseImg = resolveSourceImage(
        registry,
        linVals.baseColorTexture,
        this.decodedKtx2,
        this.pendingKtx2,
        this.placeholderEncodedTextures,
        false,
      );
      const normImg = resolveSourceImage(
        registry,
        linVals.normalTexture,
        this.decodedKtx2,
        this.pendingKtx2,
        this.placeholderEncodedTextures,
        true,
      );
      const mrImg = resolveSourceImage(
        registry,
        linVals.metallicRoughnessTexture,
        this.decodedKtx2,
        this.pendingKtx2,
        this.placeholderEncodedTextures,
        true,
      );
      const aoImg = resolveSourceImage(
        registry,
        linVals.occlusionTexture,
        this.decodedKtx2,
        this.pendingKtx2,
        this.placeholderEncodedTextures,
        true,
      );
      const emImg = resolveSourceImage(
        registry,
        linVals.emissiveTexture,
        this.decodedKtx2,
        this.pendingKtx2,
        this.placeholderEncodedTextures,
        false,
      );
      const heightImg =
        layer.blend === 'height'
          ? resolveSourceImage(
              registry,
              layer.height,
              this.decodedKtx2,
              this.pendingKtx2,
              this.placeholderEncodedTextures,
              true,
            )
          : { image: undefined, sig: 'none' };

      const values = packTerrainLayerBakeScalars(
        i,
        linVals,
        baseImg.image !== undefined,
        normImg.image !== undefined,
      );

      const heightRange = layer.blend === 'height' ? layer.heightRange : undefined;
      const sig = [
        resolved.rev,
        baseImg.sig,
        normImg.sig,
        mrImg.sig,
        aoImg.sig,
        emImg.sig,
        heightImg.sig,
        heightRange ? `${heightRange[0]},${heightRange[1]}` : '',
      ].join('|');

      inputs.push({
        index: i,
        values,
        channels: [baseImg.image, normImg.image, mrImg.image, aoImg.image, emImg.image],
        ...(heightImg.image === undefined ? {} : { height: heightImg.image }),
        ...(heightRange === undefined ? {} : { heightRange }),
        sig,
      });
    }
    return inputs;
  }

  private ensureDetailTexture(
    registry: AssetRegistryLike,
    asset: TerrainAsset,
  ): {
    readonly key: KernelResourceKey;
    readonly sig: string;
    readonly period: number;
    readonly strength: number;
    readonly enabled: boolean;
  } {
    const detail = asset.weightDetail;
    if (detail === undefined) {
      return {
        key: TERRAIN_DEFAULT_DETAIL_KEY,
        sig: 'none',
        period: 1,
        strength: 0,
        enabled: false,
      };
    }
    const resolved = resolveSourceImage(
      registry,
      detail.texture,
      this.decodedKtx2,
      this.pendingKtx2,
      this.placeholderEncodedTextures,
      true,
    );
    if (resolved.image === undefined) {
      return {
        key: TERRAIN_DEFAULT_DETAIL_KEY,
        sig: resolved.sig,
        period: detail.period,
        strength: detail.strength,
        enabled: false,
      };
    }
    const handle = extractTexHandle(registry, detail.texture);
    const num = handle === undefined ? 0 : Number(handle);
    const texKey = `ecs.terrain:detail:${resolved.sig}`;
    const prevKey = this.uploadedDetailRevs.get(num);
    if (prevKey !== texKey) {
      if (prevKey !== undefined) this.source.removeTexture(prevKey);
      const uploaded = this.source.ensureTexture({
        key: texKey,
        width: resolved.image.width,
        height: resolved.image.height,
        data: resolved.image.data,
        srgb: false,
      });
      if (!uploaded.ok) {
        return {
          key: TERRAIN_DEFAULT_DETAIL_KEY,
          sig: 'err',
          period: detail.period,
          strength: detail.strength,
          enabled: false,
        };
      }
      this.uploadedDetailRevs.set(num, texKey);
    }
    return {
      key: texKey,
      sig: `${resolved.sig}:${detail.period}:${detail.strength}`,
      period: Math.max(1e-4, detail.period),
      strength: detail.strength,
      enabled: true,
    };
  }

  private ensurePortableTerrainAsset(
    registry: AssetRegistryLike,
    keyNum: number,
    meshRev: number,
    asset: TerrainAsset,
  ): TrackedTerrainAsset | undefined {
    const defaultPeriod = Math.max(
      1,
      (Math.max(2, asset.subsectionVertices) - 1) * Math.max(0.01, asset.spacing),
    );
    const revParts: string[] = [String(meshRev)];
    const portableLayers = asset.layers.map((layer, i) =>
      buildPortableTerrainLayerDescriptor(registry, layer, i, defaultPeriod, revParts),
    );

    const stateKey = `portable|${revParts.join('|')}`;
    const cached = this.assetsByHandle.get(keyNum);
    if (cached !== undefined && cached.stateKey === stateKey) return cached;

    const meshChanged = cached === undefined || cached.meshRev !== meshRev;
    if (cached !== undefined) {
      for (const sec of cached.sections) {
        this.source.removeMaterial(sec.materialKey);
        if (meshChanged) this.source.removeMesh(sec.meshKey);
      }
    }

    const totalCols = Math.max(2, asset.columns | 0);
    const totalRows = Math.max(2, asset.rows | 0);
    const meshKey = meshChanged
      ? `ecs:terrain:${keyNum}:${meshRev}`
      : (cached?.sections[0]?.meshKey ?? `ecs:terrain:${keyNum}:${meshRev}`);
    if (meshChanged) {
      const built = buildTerrainSectionLodMeshData(asset, 0, 0, totalCols, totalRows, 0, 0);
      const mOk = this.source.ensureMesh({
        key: meshKey,
        vertices: built.vertices,
        indices: built.indices,
        boundsMin: built.boundsMin,
        boundsMax: built.boundsMax,
      });
      if (!mOk.ok) return undefined;
    }

    const portable = buildPortableTerrainTextures(asset, portableLayers);
    const portableAlbedoKey = `ecs.terrain:portable-albedo:${keyNum}`;
    const portableEmissiveKey = `ecs.terrain:portable-emissive:${keyNum}`;
    this.source.removeTexture(portableAlbedoKey);
    this.source.removeTexture(portableEmissiveKey);
    const albUp = this.source.ensureTexture({
      key: portableAlbedoKey,
      width: portable.width,
      height: portable.height,
      data: portable.albedoData,
      srgb: false,
    });
    if (!albUp.ok) return undefined;
    const emUp = this.source.ensureTexture({
      key: portableEmissiveKey,
      width: portable.width,
      height: portable.height,
      data: portable.emissiveData,
      srgb: false,
    });
    if (!emUp.ok) return undefined;

    const es = portable.emissiveScale;
    const materialKey = `ecs:terrain-mat:${keyNum}:${stateKey}`;
    const matRes = this.source.ensureMaterial({
      key: materialKey,
      baseColor: [1, 1, 1, 1],
      emissive: [es, es, es],
      metallic: 0,
      roughness: 0.85,
      baseColorTextureKey: portableAlbedoKey,
      emissiveTextureKey: portableEmissiveKey,
    });
    if (!matRes.ok) return undefined;

    const tracked: TrackedTerrainAsset = {
      keyNum,
      meshRev,
      maxLod: 0,
      stateKey,
      dynamicSig: '',
      detailTexKey: TERRAIN_DEFAULT_DETAIL_KEY,
      sections: [
        {
          sectionIndex: 0,
          colStart: 0,
          rowStart: 0,
          cols: totalCols,
          rows: totalRows,
          meshKey,
          materialKey,
          weightTexKey: TERRAIN_DEFAULT_WEIGHT_KEY,
          lodMeshKeys: new Map(),
        },
      ],
    };
    this.assetsByHandle.set(keyNum, tracked);
    return tracked;
  }

  private uploadTerrainSectionMeshAndWeights(
    registry: AssetRegistryLike,
    asset: TerrainAsset,
    spec: ReturnType<typeof buildTerrainAssetSectionSpecs>[number],
    isIds: boolean,
    meshKey: KernelResourceKey,
    weightTexKey: KernelResourceKey,
  ): boolean {
    const weightBytes = buildSectionWeightBytes(
      registry,
      asset,
      spec.sectionIndex,
      spec.colStart,
      spec.rowStart,
      spec.cols,
      spec.rows,
      spec.activeLayers,
      isIds,
    );
    if (
      !this.source.ensureTexture({
        key: weightTexKey,
        width: spec.cols,
        height: spec.rows,
        data: weightBytes,
        srgb: false,
      }).ok
    ) {
      return false;
    }
    const built = buildTerrainSectionLodMeshData(
      asset,
      spec.colStart,
      spec.rowStart,
      spec.cols,
      spec.rows,
      0,
      0,
    );
    return this.source.ensureMesh({
      key: meshKey,
      vertices: built.vertices,
      indices: built.indices,
      boundsMin: built.boundsMin,
      boundsMax: built.boundsMax,
    }).ok;
  }

  private retireStaleTerrainSections(
    cached: TrackedTerrainAsset | undefined,
    meshChanged: boolean,
  ): void {
    if (cached === undefined) return;
    for (const sec of cached.sections) {
      this.source.removeMaterial(sec.materialKey);
      if (meshChanged) {
        this.source.removeMesh(sec.meshKey);
        for (const lodKey of sec.lodMeshKeys.values()) this.source.removeMesh(lodKey);
        sec.lodMeshKeys.clear();
        this.source.removeTexture(sec.weightTexKey);
      }
    }
  }

  private isMeshKeyInUse(key: KernelResourceKey): boolean {
    for (const draw of this.activeDraws.values()) {
      if (draw.meshKey === key) return true;
    }
    return false;
  }

  private evictUnusedLodVariant(sec: TrackedTerrainSection): void {
    for (const [variant, key] of sec.lodMeshKeys) {
      if (this.isMeshKeyInUse(key)) continue;
      sec.lodMeshKeys.delete(variant);
      this.source.removeMesh(key);
      return;
    }
  }

  private resolveSectionLodMeshKey(
    asset: TerrainAsset | undefined,
    tracked: TrackedTerrainAsset,
    sec: TrackedTerrainSection,
    lod: number,
    seamMask: number,
  ): KernelResourceKey {
    if ((lod === 0 && seamMask === 0) || asset === undefined) return sec.meshKey;
    const variant = `${lod}:${seamMask}`;
    const existing = sec.lodMeshKeys.get(variant);
    if (existing !== undefined) {
      // Refresh LRU recency order on cache hit.
      sec.lodMeshKeys.delete(variant);
      sec.lodMeshKeys.set(variant, existing);
      return existing;
    }
    if (sec.lodMeshKeys.size >= MAX_LOD_MESH_VARIANTS_PER_SECTION) {
      this.evictUnusedLodVariant(sec);
    }
    const meshKey = `ecs:terrain:${tracked.keyNum}:s${sec.sectionIndex}:${tracked.meshRev}:l${lod}:m${seamMask}`;
    const built = buildTerrainSectionLodMeshData(
      asset,
      sec.colStart,
      sec.rowStart,
      sec.cols,
      sec.rows,
      lod,
      seamMask,
    );
    const uploaded = this.source.ensureMesh({
      key: meshKey,
      vertices: built.vertices,
      indices: built.indices,
      boundsMin: built.boundsMin,
      boundsMax: built.boundsMax,
    });
    if (!uploaded.ok) return sec.meshKey;
    sec.lodMeshKeys.set(variant, meshKey);
    return meshKey;
  }

  private upsertTerrainSectionMaterial(
    materialKey: KernelResourceKey,
    weightTexKey: KernelResourceKey,
    detailKey: KernelResourceKey,
    isIds: boolean,
    fallbackBaseColor: readonly [number, number, number, number],
    shaders: { readonly mainKey: string; readonly cardKey: string },
    baked: BakedTerrainLayerArrays,
    extra: Float32Array,
  ): boolean {
    const bakedBindings = [
      { binding: 7, kind: 'texture' as const, textureKey: baked.colorTexKey },
      { binding: 8, kind: 'texture' as const, textureKey: baked.normalHeightTexKey },
      { binding: 9, kind: 'texture' as const, textureKey: baked.ormTexKey },
      { binding: 10, kind: 'texture' as const, textureKey: baked.emissionTexKey },
      { binding: 11, kind: 'sampler' as const, samplerId: baked.samplerId },
    ];
    const matRes = this.source.ensureMaterial({
      key: materialKey,
      baseColor: this.supportsScene4Bgl ? fallbackBaseColor : [1, 1, 1, 1],
      metallic: 0,
      roughness: 0.85,
      ...(this.supportsScene4Bgl
        ? {
            customCardCaptureShaderKey: shaders.cardKey,
            customDeferredGbufferShaderKey: `${shaders.mainKey}:gbuf`,
            customDeferredGbufferCompactShaderKey: `${shaders.mainKey}:gbuf:compact`,
            customRtHitEvalShaderKey: isIds
              ? TERRAIN_IDS_RT_HIT_EVAL_SHADER_KEY
              : TERRAIN_WEIGHTS_RT_HIT_EVAL_SHADER_KEY,
            customRtHitEvalExtraBindings: TERRAIN_RT_HIT_EVAL_EXTRA_BINDINGS,
          }
        : {
            baseColorTextureKey: weightTexKey,
            normalTextureKey: detailKey,
          }),
      customShaderKey: shaders.mainKey,
      extraParams: extra,
      customBindings: this.supportsScene4Bgl
        ? [
            { binding: 1, kind: 'texture', textureKey: weightTexKey },
            { binding: 3, kind: 'texture', textureKey: detailKey },
            ...bakedBindings,
          ]
        : bakedBindings,
    });
    return matRes.ok;
  }

  private refreshDynamicTerrainParams(
    cached: TrackedTerrainAsset,
    asset: TerrainAsset,
    isIds: boolean,
    defaultPeriod: number,
    detail: {
      readonly key: KernelResourceKey;
      readonly period: number;
      readonly strength: number;
      readonly enabled: boolean;
    },
    shaders: { readonly mainKey: string; readonly cardKey: string },
    baked: BakedTerrainLayerArrays,
    lastMip: number,
    uniformTime: number,
    dynamicSig: string,
  ): TrackedTerrainAsset | undefined {
    if (cached.dynamicSig === dynamicSig) return cached;
    const sectionSpecs = buildTerrainAssetSectionSpecs(asset);
    for (const spec of sectionSpecs) {
      const sec = cached.sections[spec.sectionIndex];
      if (sec === undefined) continue;
      const extra = packTerrainSectionExtraParams(
        asset,
        spec.activeLayers,
        isIds,
        defaultPeriod,
        detail,
        lastMip,
        uniformTime,
      );
      if (
        !this.upsertTerrainSectionMaterial(
          sec.materialKey,
          sec.weightTexKey,
          detail.key,
          isIds,
          sec.fallbackBaseColor ?? [0.42, 0.48, 0.32, 1],
          shaders,
          baked,
          extra,
        )
      ) {
        return undefined;
      }
    }
    cached.dynamicSig = dynamicSig;
    return cached;
  }

  private buildGpuTerrainSections(
    registry: AssetRegistryLike,
    asset: TerrainAsset,
    keyNum: number,
    meshRev: number,
    meshChanged: boolean,
    cached: TrackedTerrainAsset | undefined,
    isIds: boolean,
    defaultPeriod: number,
    detail: {
      readonly key: KernelResourceKey;
      readonly period: number;
      readonly strength: number;
      readonly enabled: boolean;
    },
    shaders: { readonly mainKey: string; readonly cardKey: string },
    layerInputs: readonly TerrainBakeLayerInput[],
    baked: BakedTerrainLayerArrays,
    lastMip: number,
    uniformTime: number,
    stateKey: string,
  ): readonly TrackedTerrainSection[] | undefined {
    const trackedSections: TrackedTerrainSection[] = [];
    for (const spec of buildTerrainAssetSectionSpecs(asset)) {
      const { meshKey, weightTexKey } = resolveTerrainSectionResourceKeys(
        keyNum,
        spec.sectionIndex,
        meshRev,
        meshChanged,
        cached?.sections[spec.sectionIndex],
      );
      if (
        meshChanged &&
        !this.uploadTerrainSectionMeshAndWeights(
          registry,
          asset,
          spec,
          isIds,
          meshKey,
          weightTexKey,
        )
      ) {
        return undefined;
      }
      const extra = packTerrainSectionExtraParams(
        asset,
        spec.activeLayers,
        isIds,
        defaultPeriod,
        detail,
        lastMip,
        uniformTime,
      );
      const materialKey = `ecs:terrain-mat:${keyNum}:s${spec.sectionIndex}:${stateKey}`;
      const fallbackBaseColor = computeTerrainFallbackBaseColor(layerInputs, spec.activeLayers);
      if (
        !this.upsertTerrainSectionMaterial(
          materialKey,
          weightTexKey,
          detail.key,
          isIds,
          fallbackBaseColor,
          shaders,
          baked,
          extra,
        )
      ) {
        return undefined;
      }
      const prevSec = meshChanged ? undefined : cached?.sections[spec.sectionIndex];
      trackedSections.push({
        sectionIndex: spec.sectionIndex,
        colStart: spec.colStart,
        rowStart: spec.rowStart,
        cols: spec.cols,
        rows: spec.rows,
        meshKey,
        materialKey,
        weightTexKey,
        fallbackBaseColor,
        lodMeshKeys: prevSec?.lodMeshKeys ?? new Map(),
      });
    }
    return trackedSections;
  }

  private ensureTerrainAsset(
    registry: AssetRegistryLike,
    handle: AssetHandle,
    elapsedSeconds = 0,
  ): TrackedTerrainAsset | undefined {
    if (!this.ensureShadersAndDefaults()) return undefined;
    const keyNum = Number(handle);
    const revRes = registry.revision(handle);
    if (!revRes.ok) return undefined;
    const asset = readAssetSnapshot<TerrainAsset>(registry, handle);
    if (asset === undefined || asset.kind !== 'terrain') return undefined;

    if (!this.useGpuTerrain || this.baker === undefined) {
      return this.ensurePortableTerrainAsset(registry, keyNum, revRes.value, asset);
    }

    const layerInputs = this.buildLayerBakeInputs(registry, asset);
    const baked = this.baker.ensureBaked(keyNum, layerInputs);
    if (baked === undefined) return undefined;

    const detail = this.ensureDetailTexture(registry, asset);
    const isIds = asset.materialEncoding?.kind === 'ids';
    const shaders = this.ensureCustomSurfaceShaders(isIds, asset.surfaceWgsl);
    if (shaders === undefined) return undefined;
    const defaultPeriod = Math.max(
      1,
      (Math.max(2, asset.subsectionVertices) - 1) * Math.max(0.01, asset.spacing),
    );
    const periodSig = buildTerrainLayerPeriodSig(asset, defaultPeriod);
    const stateKey = `${revRes.value}|${baked.version}|${isIds ? 'ids' : 'w'}|${detail.sig}|${periodSig}|${shaders.hash}`;
    const uniformTime =
      !this.supportsScene4Bgl && terrainCustomSurfaceUsesTime(asset.surfaceWgsl)
        ? elapsedSeconds
        : 0;
    const dynamicSig = `${asset.surfaceParams?.join(',') ?? ''}|${uniformTime}`;
    const lastMip = Math.max(0, baked.mipLevelCount - 1);

    const cached = this.assetsByHandle.get(keyNum);
    if (cached !== undefined && cached.stateKey === stateKey) {
      return this.refreshDynamicTerrainParams(
        cached,
        asset,
        isIds,
        defaultPeriod,
        detail,
        shaders,
        baked,
        lastMip,
        uniformTime,
        dynamicSig,
      );
    }

    const meshChanged = cached === undefined || cached.meshRev !== revRes.value;
    this.retireStaleTerrainSections(cached, meshChanged);

    const trackedSections = this.buildGpuTerrainSections(
      registry,
      asset,
      keyNum,
      revRes.value,
      meshChanged,
      cached,
      isIds,
      defaultPeriod,
      detail,
      shaders,
      layerInputs,
      baked,
      lastMip,
      uniformTime,
      stateKey,
    );
    if (trackedSections === undefined) return undefined;

    const tracked: TrackedTerrainAsset = {
      keyNum,
      meshRev: revRes.value,
      maxLod: terrainMaxLodForSubsection(asset.subsectionVertices),
      stateKey,
      dynamicSig,
      detailTexKey: detail.key,
      sections: trackedSections,
    };
    this.assetsByHandle.set(keyNum, tracked);
    return tracked;
  }

  private allocateSectionSynthId(entity: number, sectionIndex: number): number {
    const k = `${entity}:${sectionIndex}`;
    const existing = this.sectionSynthIds.get(k);
    if (existing !== undefined) return existing;
    const id = this.nextSyntheticId++;
    this.sectionSynthIds.set(k, id);
    return id;
  }

  private recordActiveDraw(
    synthId: number,
    meshKey: KernelResourceKey,
    tx: number,
    ty: number,
    tz: number,
    pvt?: readonly [number, number, number],
  ): TrackedTerrainDraw {
    const px = tx + (pvt?.[0] ?? 0);
    const py = ty + (pvt?.[1] ?? 0);
    const pz = tz + (pvt?.[2] ?? 0);
    const existing = this.activeDraws.get(synthId);
    if (existing === undefined) {
      const m = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, px, py, pz, 1]);
      const created: TrackedTerrainDraw = {
        meshKey,
        currModel: m,
        prevModel: m.slice(),
        moved: false,
        meshChanged: false,
      };
      this.activeDraws.set(synthId, created);
      return created;
    }
    if (existing.meshKey !== meshKey) {
      existing.meshKey = meshKey;
      existing.meshChanged = true;
    }
    if (
      existing.currModel[12] !== px ||
      existing.currModel[13] !== py ||
      existing.currModel[14] !== pz
    ) {
      existing.currModel[12] = px;
      existing.currModel[13] = py;
      existing.currModel[14] = pz;
      existing.moved = true;
    }
    return existing;
  }

  sync(
    world: World,
    upsertOut: KernelStandardRenderObjectInput[],
    removedOut: number[],
    cameraPos?: readonly [number, number, number],
    preViewTranslation?: readonly [number, number, number],
    elapsedSeconds = 0,
  ): void {
    const registry = getWorldAssetRegistry(world);
    const seen = new Set<number>();
    if (registry !== undefined) {
      const terrainComp =
        world.components.resolve(TERRAIN_HOOKS.Terrain.name) ?? TERRAIN_HOOKS.Terrain;
      const q = world.query({ read: [terrainComp] });
      if (q.ok) {
        q.value.forEach((row) => {
          const comp = row.get(terrainComp);
          const handle = comp.asset as unknown as AssetHandle;
          const tracked = this.ensureTerrainAsset(registry, handle, elapsedSeconds);
          if (tracked === undefined) return;
          const [tx, ty, tz] = readEntityTranslation(world, row.entity);
          const shadowRes = world.get(row.entity, TERRAIN_HOOKS.ShadowParticipation);
          const castShadow = shadowRes.ok ? shadowRes.value.cast !== false : true;
          const receiveShadow = shadowRes.ok ? shadowRes.value.receive !== false : true;
          const multiSection = tracked.sections.length > 1;
          const forcedLod = comp.forcedLod ?? -1;
          const useLod =
            this.useGpuTerrain &&
            tracked.maxLod > 0 &&
            (forcedLod >= 0 || (multiSection && cameraPos !== undefined));
          const assetForLod = useLod
            ? readAssetSnapshot<TerrainAsset>(registry, handle)
            : undefined;
          if (
            comp.lod0Diameter !== undefined &&
            Number.isFinite(comp.lod0Diameter) &&
            comp.lod0Diameter > 4 &&
            !this.warnedCoarseLod0Entities.has(row.entity)
          ) {
            this.warnedCoarseLod0Entities.add(row.entity);
            console.warn(
              `[forgeax/terrain] Terrain.lod0Diameter=${comp.lod0Diameter} is a dimensionless screen threshold (larger = coarser, default 1; e.g. 0.5 keeps LOD 0 twice as far), not world metres. Omit lod0Diameter or use <= 2 for detailed foreground terrain.`,
            );
          }
          const lodPlans =
            assetForLod !== undefined
              ? computeTerrainSectionLodPlan(
                  assetForLod,
                  [tx, ty, tz],
                  cameraPos ?? [0, 0, 0],
                  terrainLodDistanceScale(comp.lod0Diameter),
                  forcedLod,
                )
              : undefined;
          for (const sec of tracked.sections) {
            const synthId = this.allocateSectionSynthId(row.entity, sec.sectionIndex);
            seen.add(synthId);
            const plan = lodPlans?.[sec.sectionIndex];
            const lod = plan?.lod ?? 0;
            const seamMask = plan !== undefined ? terrainSectionSeamMask(lod, plan.neighbors) : 0;
            const meshKey = this.resolveSectionLodMeshKey(assetForLod, tracked, sec, lod, seamMask);
            this.recordActiveDraw(synthId, meshKey, tx, ty, tz, preViewTranslation);
            const sig = `${meshKey}|${sec.materialKey}|${tracked.stateKey}|${tx},${ty},${tz}|${castShadow}|${receiveShadow}`;
            if (this.entitySigs.get(synthId) === sig) continue;
            this.entitySigs.set(synthId, sig);
            this.activeSyntheticIds.add(synthId);
            upsertOut.push({
              entityId: synthId,
              meshKey,
              materialKey: sec.materialKey,
              worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]),
              layerMask: 1,
              castShadow,
              receiveShadow,
            });
          }
        });
      }
    }
    for (const prevId of this.activeSyntheticIds) {
      if (!seen.has(prevId)) {
        removedOut.push(prevId);
        this.activeSyntheticIds.delete(prevId);
        this.activeDraws.delete(prevId);
        this.entitySigs.delete(prevId);
      }
    }
    for (const [k, id] of this.sectionSynthIds) {
      if (!seen.has(id)) this.sectionSynthIds.delete(k);
    }
  }

  /**
   * Emits rigid depth-prepass / velocity draws for active terrain sections so Reverse-Z
   * `standard-depth-prepass`, HZB occlusion, Screen SSAO, and TemporalUpscaler reprojection see real terrain depth.
   * LOD/mesh transitions mark `untrackedDisp` so temporal history invalidates cleanly.
   */
  collectVelocityDraws(
    getMeshRec: (k: KernelResourceKey) => VelocityMeshRecordInput | undefined,
    scopeKey: (k: KernelResourceKey) => KernelResourceKey,
    out: SceneVelocityDrawItem[],
  ): void {
    for (const draw of this.activeDraws.values()) {
      const rec = getMeshRec(scopeKey(draw.meshKey)) ?? getMeshRec(draw.meshKey);
      if (rec === undefined) continue;
      out.push(
        assembleVelocityDrawItem(
          rec,
          draw.currModel,
          draw.prevModel,
          draw.moved,
          true,
          undefined,
          undefined,
          1,
          undefined,
          'back',
          draw.meshChanged,
          {
            reactive: 0,
            hasPixelAnimation: false,
            materialClass: 2,
            forwardOnlyInDeferred: true,
          },
        ),
      );
    }
  }

  resetVelocityHistory(): void {
    for (const draw of this.activeDraws.values()) {
      draw.prevModel.set(draw.currModel);
      draw.moved = false;
      draw.meshChanged = false;
    }
  }

  prepareFrame(): void {
    this.baker?.prepareFrame();
  }

  notifyFrameSubmitted(): void {
    this.baker?.notifyFrameSubmitted();
    for (const draw of this.activeDraws.values()) {
      if (draw.moved) {
        draw.prevModel.set(draw.currModel);
        draw.moved = false;
      }
      draw.meshChanged = false;
    }
  }

  hasComponents(world: World): boolean {
    if (this.activeSyntheticIds.size > 0) return true;
    const tc = world.components.resolve(TERRAIN_HOOKS.Terrain.name) ?? TERRAIN_HOOKS.Terrain;
    const q = world.query({ with: [tc] });
    if (!q.ok) return false;
    let any = false;
    q.value.forEach(() => {
      any = true;
    });
    return any;
  }

  hasPendingEncodedTextures(): boolean {
    return this.pendingKtx2.size > 0 || this.placeholderEncodedTextures.size > 0;
  }

  clear(): void {
    this.baker?.dispose();
    for (const key of this.customSurfaceShaderKeys) {
      this.source.removeCustomShader?.(key);
    }
    this.customSurfaceShaderKeys.clear();
    this.assetsByHandle.clear();
    this.uploadedDetailRevs.clear();
    this.placeholderEncodedTextures.clear();
    this.activeSyntheticIds.clear();
    this.sectionSynthIds.clear();
    this.activeDraws.clear();
    this.entitySigs.clear();
    this.shadersRegistered = false;
  }
}

export { EcsTerrainSync as KernelTerrainSync };
