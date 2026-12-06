// Bridges split Render Worker `RenderPublicationMessage` frames, mesh residency,
// and closed-level row preparation onto unified `KernelRenderHost` via a
// worker-local mirror `World` bound to `createKernelCompatRenderer`'s assets.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { meshAttributeWindow } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_FXAA,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  ANTIALIAS_TAA,
  ANTIALIAS_TSR,
  BLOOM_DISABLED,
  BLOOM_ENABLED,
  CAMERA_PROJECTION_ORTHOGRAPHIC,
  CAMERA_PROJECTION_PERSPECTIVE,
  Camera,
  DynamicGeometryError,
  type FrameReceipt,
  Materials,
  MeshFilter,
  MeshRenderer,
  type PreparedPublishedMeshResidency,
  type PublishedMeshPreparation,
  type PublishedMeshPreparationOptions,
  type PublishedMeshTransferReservation,
  type PublishedRenderFrameInput,
  type RenderError,
  type Renderer,
  type RenderFeature,
  type RenderFrameInput,
  RenderPublicationError,
  type RenderPublicationIdentity,
  type RenderSceneBounds,
  type RenderWorldLease,
  setLightFunctionAtlasSettings,
  TONEMAP_ACES_FILMIC,
  TONEMAP_AGX,
  TONEMAP_CINEON,
  TONEMAP_LINEAR,
  TONEMAP_NEUTRAL,
  TONEMAP_NONE,
  TONEMAP_REINHARD,
  TONEMAP_REINHARD_EXTENDED,
  TONEMAP_UE_FILMIC,
  type ViewportHitRequest,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine-render';
import {
  type ClosedLevelAssetHold,
  type ClosedLevelAssetPublication,
  decodeRenderPublication,
  installPublicationPrograms,
  type PublishedLevelMeshInput,
  type PublishedLevelPreparation,
  type RenderPublication,
  StagedMeshSourceError,
} from '@forgeax/engine-render/internal';
import { GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  type Asset,
  type AssetHandle,
  err,
  type MaterialAsset,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import {
  createWorkerGpuViewportHitController,
  type WorkerGpuHitMeshEntry,
} from './worker-gpu-viewport-hit';
import {
  decomposeWorldMat4,
  extractPublishedOpticalFields,
  publishedLightsSignature,
  remapPublishedMaterialHandles,
  replacePublishedLights,
} from './worker-published-env-sync';

type RenderPublicationMetadata = RenderPublication['metadata'];

const DEFAULT_DYNAMIC_GEOMETRY_BUDGET_BYTES = 256 * 1024 * 1024;
const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** Receiver-side level sync seam decoupled from legacy WeakMap access. */
export interface PublishedLevelHost {
  retainAsset(
    identity: RenderPublicationIdentity,
    asset: ClosedLevelAssetPublication,
  ): Result<ClosedLevelAssetHold, RenderPublicationError>;
  installPrograms(programs: RenderPublication['programs']): void;
  prepareLevel(input: PublishedLevelMeshInput): PublishedLevelPreparation;
}

export interface KernelPublishedRendererAdapterParams {
  readonly baseRenderer: Renderer;
  readonly assets: AssetRegistry;
  readonly identity: RenderPublicationIdentity;
  readonly dynamicGeometryMeshBudgetBytes?: number | undefined;
  readonly gpuDevice?: GPUDevice | undefined;
  readonly features?: readonly RenderFeature<unknown>[] | undefined;
}

export interface KernelPublishedRendererAdapter {
  readonly renderer: Renderer;
  readonly levelHost: PublishedLevelHost;
}

interface MirroredEntity {
  entity: EntityHandle | undefined;
  meshSourceHandle: number | undefined;
  localAabb: Float32Array | undefined;
  readonly worldMatrix: Float32Array;
}

interface PreparedMeshRecord {
  readonly key: string;
  readonly meshHandle: number;
  readonly revision: number;
  readonly bytes: number;
  readonly mesh: MeshAsset;
  readonly deviceGeneration: number;
  released: boolean;
}

function makeKernelPublicationError(
  reason: RenderPublicationError['detail']['reason'],
  subject: string,
): RenderError {
  return new RenderPublicationError({ reason, subject }) as unknown as RenderError;
}

function estimateMeshBytes(mesh: MeshAsset): number {
  let bytes = 0;
  const attrs = mesh.attributes as
    | Record<string, { readonly byteLength?: number } | undefined>
    | undefined;
  if (attrs !== undefined) {
    for (const attr of Object.values(attrs)) {
      if (attr !== undefined && typeof attr.byteLength === 'number') bytes += attr.byteLength;
    }
  }
  if (mesh.indices !== undefined && typeof mesh.indices.byteLength === 'number') {
    bytes += mesh.indices.byteLength;
  }
  return Math.max(1, bytes);
}

function readExplicitMeshAabb(mesh: MeshAsset): Float32Array | undefined {
  const bounds = (
    mesh as {
      readonly bounds?: {
        readonly min?: readonly [number, number, number];
        readonly max?: readonly [number, number, number];
      };
    }
  ).bounds;
  if (bounds?.min === undefined || bounds.max === undefined) return undefined;
  const out = new Float32Array([
    bounds.min[0],
    bounds.min[1],
    bounds.min[2],
    bounds.max[0],
    bounds.max[1],
    bounds.max[2],
  ]);
  for (let i = 0; i < 6; i++) {
    if (!Number.isFinite(out[i])) return undefined;
  }
  return bounds.min[0] <= bounds.max[0] &&
    bounds.min[1] <= bounds.max[1] &&
    bounds.min[2] <= bounds.max[2]
    ? out
    : undefined;
}

function computeLocalAabbFromMesh(mesh: MeshAsset): Float32Array | undefined {
  const explicit = readExplicitMeshAabb(mesh);
  if (explicit !== undefined) return explicit;
  const posWin = meshAttributeWindow(mesh, 'position');
  if (posWin === undefined || posWin.count < 1) return undefined;
  const { data, offset, stride, count } = posWin;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const base = offset + i * stride;
    const x = data[base] ?? 0;
    const y = data[base + 1] ?? 0;
    const z = data[base + 2] ?? 0;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }
  if (!Number.isFinite(minX)) return undefined;
  return new Float32Array([minX, minY, minZ, maxX, maxY, maxZ]);
}

function numAt(values: ArrayLike<number>, index: number): number {
  return values[index] ?? 0;
}

function transformAabb(local: Float32Array, m: Float32Array): RenderSceneBounds {
  const min: [number, number, number] = [numAt(m, 12), numAt(m, 13), numAt(m, 14)];
  const max: [number, number, number] = [min[0], min[1], min[2]];
  for (let col = 0; col < 3; col++) {
    const cMin = numAt(local, col);
    const cMax = numAt(local, col + 3);
    for (let row = 0; row < 3; row++) {
      const basis = numAt(m, col * 4 + row);
      const a = basis * cMin;
      const b = basis * cMax;
      min[row] = numAt(min, row) + Math.min(a, b);
      max[row] = numAt(max, row) + Math.max(a, b);
    }
  }
  return { min, max } as unknown as RenderSceneBounds;
}

function readNumericSequence(value: unknown): ArrayLike<number> | undefined {
  if (Array.isArray(value)) return value as ArrayLike<number>;
  if (ArrayBuffer.isView(value) && 'length' in value) {
    return value as unknown as ArrayLike<number>;
  }
  return undefined;
}

function toColorTuple(
  value: unknown,
  fallback: readonly [number, number, number, number],
  opacity?: unknown,
): [number, number, number, number] {
  const seq = readNumericSequence(value);
  if (seq === undefined || seq.length < 3)
    return [fallback[0], fallback[1], fallback[2], fallback[3]];
  const alpha =
    seq.length >= 4 ? (seq[3] ?? fallback[3]) : typeof opacity === 'number' ? opacity : fallback[3];
  return [seq[0] ?? fallback[0], seq[1] ?? fallback[1], seq[2] ?? fallback[2], alpha];
}

function toVec3Tuple(
  value: unknown,
  fallback: readonly [number, number, number],
): [number, number, number] {
  const seq = readNumericSequence(value);
  if (seq === undefined || seq.length < 3) return [fallback[0], fallback[1], fallback[2]];
  return [seq[0] ?? fallback[0], seq[1] ?? fallback[1], seq[2] ?? fallback[2]];
}

function isUnlitMaterialSnapshot(snapshot: Record<string, unknown>): boolean {
  if (
    snapshot.type === 'unlit' ||
    snapshot.surfaceModel === 'unlit' ||
    (typeof snapshot.materialShaderId === 'string' && snapshot.materialShaderId.includes('unlit'))
  ) {
    return true;
  }
  const passes = snapshot.passes;
  if (!Array.isArray(passes)) return false;
  for (const pass of passes) {
    if (typeof pass !== 'object' || pass === null) continue;
    const program = (pass as { readonly program?: { readonly module?: unknown } }).program;
    if (typeof program?.module === 'string' && program.module.includes('unlit')) return true;
  }
  return false;
}

function sanitizePublishedMeshForMirror(mesh: MeshAsset): MeshAsset {
  const hasForeignDefault = mesh.materialSlots.some((slot) => slot.defaultMaterial !== undefined);
  const hasForeignLods = mesh.lods !== undefined && mesh.lods.length > 0;
  if (!hasForeignDefault && !hasForeignLods) return mesh;
  const materialSlots = hasForeignDefault
    ? mesh.materialSlots.map((slot) =>
        slot.defaultMaterial === undefined
          ? slot
          : {
              slotName: slot.slotName,
              ...(slot.sourceKey === undefined ? {} : { sourceKey: slot.sourceKey }),
            },
      )
    : mesh.materialSlots;
  if (!hasForeignLods) return { ...mesh, materialSlots };
  const { lods: _droppedLods, ...rest } = mesh;
  return { ...rest, materialSlots };
}

function sanitizePublishedAssetForMirror(value: Asset): Asset {
  if ((value as { readonly kind?: string }).kind === 'mesh') {
    return sanitizePublishedMeshForMirror(value as MeshAsset);
  }
  return value;
}

const PUBLISHED_TONEMAP_CODES: Readonly<Record<string, number>> = {
  none: TONEMAP_NONE,
  'reinhard-extended': TONEMAP_REINHARD_EXTENDED,
  reinhard: TONEMAP_REINHARD,
  linear: TONEMAP_LINEAR,
  cineon: TONEMAP_CINEON,
  'aces-filmic': TONEMAP_ACES_FILMIC,
  agx: TONEMAP_AGX,
  neutral: TONEMAP_NEUTRAL,
  'ue-filmic': TONEMAP_UE_FILMIC,
};

const PUBLISHED_ANTIALIAS_CODES: Readonly<Record<string, number>> = {
  none: ANTIALIAS_NONE,
  fxaa: ANTIALIAS_FXAA,
  msaa: ANTIALIAS_MSAA,
  taa: ANTIALIAS_TAA,
  smaa: ANTIALIAS_SMAA,
  tsr: ANTIALIAS_TSR,
  'msaa-fxaa': ANTIALIAS_MSAA_FXAA,
};

function encodePublishedTonemap(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return PUBLISHED_TONEMAP_CODES[value];
  return undefined;
}

function encodePublishedAntialias(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return PUBLISHED_ANTIALIAS_CODES[value];
  return undefined;
}

function encodePublishedBloom(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (value === 'on') return BLOOM_ENABLED;
  if (value === 'off') return BLOOM_DISABLED;
  return undefined;
}

type LocalTextureResolver = (sourceHandle: unknown) => AssetHandle | undefined;

function materialSnapshotToAsset(
  snapshot: unknown,
  resolveTexture?: LocalTextureResolver,
): MaterialAsset | undefined {
  if (typeof snapshot !== 'object' || snapshot === null) return undefined;
  const s = snapshot as Record<string, unknown>;
  const baseColor = toColorTuple(s.baseColor, [1, 1, 1, 1], s.opacity);
  const baseColorTexture = resolveTexture?.(s.baseColorTexture);
  if (isUnlitMaterialSnapshot(s)) {
    return Materials.unlit(baseColor, {
      ...(baseColorTexture === undefined ? {} : { baseColorTexture }),
      ...(s.doubleSided === true ? { doubleSided: true } : {}),
    }) as unknown as MaterialAsset;
  }
  const emissiveTexture = resolveTexture?.(s.emissiveTexture);
  const normalTexture = resolveTexture?.(s.normalTexture);
  const metallicRoughnessTexture = resolveTexture?.(s.metallicRoughnessTexture);
  const occlusionTexture = resolveTexture?.(s.occlusionTexture);
  const emissive =
    s.emissiveTexture !== undefined && emissiveTexture === undefined
      ? ([0, 0, 0] as [number, number, number])
      : toVec3Tuple(s.emissive, [0, 0, 0]);
  return Materials.standard({
    baseColor,
    metallic: typeof s.metallic === 'number' ? s.metallic : 0,
    roughness: typeof s.roughness === 'number' ? s.roughness : 0.5,
    emissive,
    ...extractPublishedOpticalFields(s, toVec3Tuple),
    ...(baseColorTexture === undefined ? {} : { baseColorTexture }),
    ...(normalTexture === undefined ? {} : { normalTexture }),
    ...(metallicRoughnessTexture === undefined ? {} : { metallicRoughnessTexture }),
    ...(occlusionTexture === undefined ? {} : { occlusionTexture }),
    ...(emissiveTexture === undefined ? {} : { emissiveTexture }),
    ...(s.doubleSided === true ? { doubleSided: true } : {}),
  }) as unknown as MaterialAsset;
}

function registerPublishedAsset(assets: AssetRegistry, value: Asset): AssetHandle | undefined {
  const created = assets.create(sanitizePublishedAssetForMirror(value) as never);
  return created.ok ? created.value : undefined;
}

function syncCameraEntity(
  world: World,
  existing: EntityHandle | undefined,
  metadata: RenderPublicationMetadata,
): EntityHandle | undefined {
  const cam = metadata.cameras[0];
  if (cam === undefined) {
    if (existing !== undefined) world.despawn(existing);
    return undefined;
  }
  const projection =
    cam.projection === 'orthographic'
      ? CAMERA_PROJECTION_ORTHOGRAPHIC
      : CAMERA_PROJECTION_PERSPECTIVE;
  const tonemap = encodePublishedTonemap(cam.tonemap);
  const bloom = encodePublishedBloom(cam.bloom);
  const antialias = encodePublishedAntialias(cam.antialias);
  const cameraData = {
    projection,
    fov: cam.fov,
    aspect: cam.aspect,
    near: cam.near,
    far: cam.far,
    left: cam.orthoLeft,
    right: cam.orthoRight,
    bottom: cam.orthoBottom,
    top: cam.orthoTop,
    clearColor: cam.clearColor,
    exposure: cam.exposure,
    whitePoint: cam.whitePoint,
    ...(typeof cam.autoAspect === 'boolean' ? { autoAspect: cam.autoAspect } : {}),
    ...(typeof cam.postProcessing === 'boolean' ? { postProcessing: cam.postProcessing } : {}),
    ...(tonemap !== undefined ? { tonemap } : {}),
    ...(bloom !== undefined ? { bloom } : {}),
    bloomThreshold: cam.bloomThreshold,
    bloomIntensity: cam.bloomIntensity,
    bloomSmoothWidth: cam.bloomSmoothWidth,
    bloomRadius: cam.bloomRadius,
    ...(antialias !== undefined ? { antialias } : {}),
  };
  const globalData = { world: cam.world, presentation: cam.world };
  const transformData =
    cam.world !== undefined
      ? decomposeWorldMat4(cam.world)
      : { pos: [cam.position[0], cam.position[1], cam.position[2]] };
  if (existing !== undefined && world.hasComponent(existing, Camera)) {
    world.set(existing, Camera, cameraData as never);
    world.set(existing, Transform, transformData as never);
    world.set(existing, GlobalTransform, globalData as never);
    return existing;
  }
  const spawned = world.spawn(
    { component: Transform, data: transformData as never },
    { component: GlobalTransform, data: globalData as never },
    { component: Camera, data: cameraData as never },
  );
  if (!spawned.ok) return undefined;
  propagateTransforms(world);
  world.set(spawned.value, GlobalTransform, globalData as never);
  return spawned.value;
}

function evaluatePublishedFeatureFeedback(
  packet: RenderPublication,
  features: ReadonlyMap<string, RenderFeature<unknown>>,
  frameNumber: number,
): readonly { readonly identity: string; readonly feedback: unknown }[] {
  if (packet.features.length === 0 || features.size === 0) return [];
  const results: { readonly identity: string; readonly feedback: unknown }[] = [];
  const planContext = {
    views: [
      {
        identity: 'main',
        render: true,
        width: 1,
        height: 1,
        frame: { frameNumber, width: 1, height: 1 },
        targets: [
          { name: 'color', kind: 'color', format: 'rgba16float', width: 1, height: 1 },
          { name: 'depth', kind: 'depth', format: 'depth32float', width: 1, height: 1 },
          { name: 'swapchain', kind: 'swapchain', format: 'bgra8unorm', width: 1, height: 1 },
        ],
      },
    ],
  };
  for (const row of packet.features) {
    if (row.failure !== undefined) continue;
    const feature = features.get(row.identity);
    if (feature === undefined || typeof feature.plan !== 'function') continue;
    try {
      const planned = feature.plan(row.data, planContext as never);
      if (planned.ok) {
        results.push({ identity: row.identity, feedback: planned.value.sourceFeedback });
      }
    } catch {
      // Feature plan exceptions are isolated from unrelated publication frames.
    }
  }
  return results;
}

/**
 * Wraps a `KernelCompatRendererHost`'s `Renderer` so split Render Worker
 * `PublishedRenderFrameInput` draws, mesh residency transfers, entity bounds,
 * and closed-level row staging execute on `KernelRenderHost`.
 */
export function createKernelPublishedRendererAdapter(
  params: KernelPublishedRendererAdapterParams,
): KernelPublishedRendererAdapter {
  const { baseRenderer, assets, identity } = params;
  const activeFeatures = new Map<string, RenderFeature<unknown>>(
    (params.features ?? []).map((feature) => [feature.identity, feature]),
  );
  const budgetBytes =
    params.dynamicGeometryMeshBudgetBytes ?? DEFAULT_DYNAMIC_GEOMETRY_BUDGET_BYTES;
  const mirrorWorld = new World();
  mirrorWorld.bindAssets(assets);
  const attachRes = baseRenderer.attach(mirrorWorld);
  const mirrorLease: RenderWorldLease | undefined = attachRes.ok ? attachRes.value : undefined;

  let disposed = false;
  let acceptedRevision = 0;
  let lastDrawnFrameId = 0;
  let acceptedMetadata: RenderPublicationMetadata | undefined;
  let cameraEntity: EntityHandle | undefined;
  let lightEntities: EntityHandle[] = [];
  let lastLightSignature: string | undefined;
  let reservedBytes = 0;
  let preparedBytes = 0;

  const sourceAssetHandles = new Map<number, AssetHandle>();
  const sourceAssetValues = new Map<number, Asset>();
  const guidToSourceHandle = new Map<string, number>();
  const findByGuidHost = assets as unknown as {
    findByGuid?: (guid: string) => AssetHandle | undefined;
  };
  const prevFindByGuid = findByGuidHost.findByGuid?.bind(assets);
  findByGuidHost.findByGuid = (guid: string) => {
    const sh = guidToSourceHandle.get(guid.toLowerCase());
    if (sh !== undefined) {
      const mapped = sourceAssetHandles.get(sh);
      if (mapped !== undefined) return mapped;
    }
    return prevFindByGuid?.(guid);
  };
  const sourceAssetAabbs = new Map<number, Float32Array>();
  const publishedMaterialHandles = new Map<number, AssetHandle>();
  const mirroredEntities = new Map<number, MirroredEntity>();
  const preparedMeshes = new Map<string, PreparedMeshRecord>();
  const latestPreparedByHandle = new Map<number, PreparedMeshRecord>();
  const drawnMeshByFrame = new Map<number, ReadonlyMap<number, number>>();
  const levelAssets = new Map<string, { readonly value: Asset; current: boolean }>();
  const levelAssetsByHandle = new Map<number, Asset>();
  const stagedEntityBounds = new Map<
    number,
    { readonly localAabb: Float32Array; readonly worldMatrix: Float32Array; visible: boolean }
  >();
  let fallbackMaterialHandle: AssetHandle | undefined;

  const ensureFallbackMaterial = (): AssetHandle | undefined => {
    if (fallbackMaterialHandle !== undefined) return fallbackMaterialHandle;
    fallbackMaterialHandle = registerPublishedAsset(
      assets,
      Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] }) as unknown as MaterialAsset,
    );
    return fallbackMaterialHandle;
  };

  const currentDeviceGeneration = (): number =>
    baseRenderer.currentDeviceGeneration?.() ??
    baseRenderer.inspect({ fields: ['frame'] }).frame.deviceGeneration;

  const collectGpuHitMeshes = (): WorkerGpuHitMeshEntry[] => {
    const entries: WorkerGpuHitMeshEntry[] = [];
    for (const [entityKey, record] of mirroredEntities) {
      if (record.meshSourceHandle === undefined) continue;
      const asset = sourceAssetValues.get(record.meshSourceHandle);
      if (asset === undefined || (asset as { readonly kind?: string }).kind !== 'mesh') continue;
      entries.push({
        entityKey,
        meshSourceHandle: record.meshSourceHandle,
        mesh: asset as MeshAsset,
        worldMatrix: record.worldMatrix,
      });
    }
    return entries;
  };

  const gpuHit =
    params.gpuDevice !== undefined
      ? createWorkerGpuViewportHitController(params.gpuDevice, () => ({
          metadata: acceptedMetadata,
          meshes: collectGpuHitMeshes(),
          frameId: lastDrawnFrameId,
          publicationRevision: acceptedRevision,
          deviceGeneration: currentDeviceGeneration(),
        }))
      : undefined;

  const releaseSourceAsset = (sourceHandle: number): void => {
    gpuHit?.invalidateMesh(sourceHandle);
    const local = sourceAssetHandles.get(sourceHandle);
    if (local !== undefined) {
      assets.release(local);
      sourceAssetHandles.delete(sourceHandle);
    }
    sourceAssetValues.delete(sourceHandle);
    sourceAssetAabbs.delete(sourceHandle);
  };

  const upsertSourceAsset = (sourceHandle: number, rawValue: Asset): void => {
    const value = remapPublishedMaterialHandles(rawValue, sourceAssetHandles);
    gpuHit?.invalidateMesh(sourceHandle);
    const existingLocal = sourceAssetHandles.get(sourceHandle);
    let local: AssetHandle | undefined;
    if (existingLocal !== undefined) {
      const replaced = assets.replace(
        existingLocal,
        sanitizePublishedAssetForMirror(value) as never,
      );
      if (replaced.ok) local = existingLocal;
      else releaseSourceAsset(sourceHandle);
    }
    if (local === undefined) {
      local = registerPublishedAsset(assets, value);
      if (local !== undefined) sourceAssetHandles.set(sourceHandle, local);
    }
    sourceAssetValues.set(sourceHandle, value);
    let aabb: Float32Array | undefined;
    if ((value as { readonly kind?: string }).kind === 'mesh') {
      aabb = computeLocalAabbFromMesh(value as MeshAsset);
      if (aabb !== undefined) sourceAssetAabbs.set(sourceHandle, aabb);
      else sourceAssetAabbs.delete(sourceHandle);
    }
    if (local !== undefined) {
      for (const record of mirroredEntities.values()) {
        if (record.meshSourceHandle !== sourceHandle) continue;
        if (aabb !== undefined) record.localAabb = aabb;
        if (record.entity !== undefined && mirrorWorld.hasComponent(record.entity, MeshFilter)) {
          mirrorWorld.set(record.entity, MeshFilter, { assetHandle: local } as never);
        }
      }
    }
  };

  const resolveLocalTexture: LocalTextureResolver = (sourceHandle) => {
    if (typeof sourceHandle !== 'number' || sourceHandle <= 0) return undefined;
    const kind = (sourceAssetValues.get(sourceHandle) as { readonly kind?: string } | undefined)
      ?.kind;
    return kind === 'texture' || kind === 'gpu-texture'
      ? sourceAssetHandles.get(sourceHandle)
      : undefined;
  };

  const syncPacketMaterials = (packet: RenderPublication): void => {
    for (const retiredMat of packet.retiredMaterials) {
      const local = publishedMaterialHandles.get(retiredMat);
      if (local !== undefined) {
        assets.release(local);
        publishedMaterialHandles.delete(retiredMat);
      }
    }
    for (const mat of packet.materials) {
      const asset = materialSnapshotToAsset(mat.value, resolveLocalTexture);
      if (asset === undefined) continue;
      const prev = publishedMaterialHandles.get(mat.id);
      if (prev !== undefined) {
        if (assets.replace(prev as never, asset as never).ok) continue;
        assets.release(prev);
      }
      const local = registerPublishedAsset(assets, asset);
      if (local !== undefined) publishedMaterialHandles.set(mat.id, local);
    }
  };

  const syncPacketSourceRows = (packet: RenderPublication): void => {
    const deferredMaterials: { readonly handle: number; readonly value: Asset }[] = [];
    for (const row of packet.assets) {
      if (typeof row.guid === 'string' && row.guid.length > 0) {
        guidToSourceHandle.set(row.guid.toLowerCase(), row.handle);
      }
      if ((row.value as { readonly kind?: string }).kind === 'material') {
        deferredMaterials.push({ handle: row.handle, value: row.value });
      } else {
        upsertSourceAsset(row.handle, row.value);
      }
    }
    for (const prepared of packet.preparedAssets ?? []) {
      const record = preparedMeshes.get(`${prepared.handle}:${prepared.revision}`);
      if (record !== undefined && !record.released) upsertSourceAsset(prepared.handle, record.mesh);
    }
    for (const versionRow of packet.assetVersions ?? []) {
      if (
        !('value' in versionRow) ||
        versionRow.value === undefined ||
        sourceAssetHandles.has(versionRow.handle)
      ) {
        continue;
      }
      if ((versionRow.value as { readonly kind?: string }).kind === 'material') {
        deferredMaterials.push({ handle: versionRow.handle, value: versionRow.value });
      } else {
        upsertSourceAsset(versionRow.handle, versionRow.value);
      }
    }
    for (const row of deferredMaterials) upsertSourceAsset(row.handle, row.value);
  };

  const syncPacketAssets = (packet: RenderPublication): void => {
    if (packet.programs.length > 0) installPublicationPrograms(assets, packet.programs);
    for (const retired of packet.retiredAssets) releaseSourceAsset(retired);
    syncPacketSourceRows(packet);
    syncPacketMaterials(packet);
  };

  const resolvePublishedMaterials = (
    snapshot: RenderPublication['templates'][number]['snapshot'],
  ): AssetHandle[] => {
    const localMaterials: AssetHandle[] = [];
    for (const id of snapshot.materials) {
      const localMat = publishedMaterialHandles.get(id);
      if (localMat !== undefined) localMaterials.push(localMat);
    }
    if (localMaterials.length === 0 && typeof snapshot.material === 'number') {
      const primary = publishedMaterialHandles.get(snapshot.material);
      if (primary !== undefined) localMaterials.push(primary);
    }
    if (localMaterials.length === 0) {
      const fallback = ensureFallbackMaterial();
      if (fallback !== undefined) localMaterials.push(fallback);
    }
    return localMaterials;
  };

  const resolvePublishedMesh = (meshSourceHandle: number | undefined): AssetHandle | undefined => {
    if (meshSourceHandle === undefined) return undefined;
    const direct = sourceAssetHandles.get(meshSourceHandle);
    if (direct !== undefined) return direct;
    const staged = levelAssetsByHandle.get(meshSourceHandle);
    if (staged !== undefined) {
      upsertSourceAsset(meshSourceHandle, staged);
      return sourceAssetHandles.get(meshSourceHandle);
    }
    return undefined;
  };

  const syncEntityRow = (
    entityKey: number,
    template: RenderPublication['templates'][number],
  ): boolean => {
    const meshSourceHandle = template.snapshot.assetHandle;
    const localMesh = resolvePublishedMesh(meshSourceHandle);
    const localMaterials = resolvePublishedMaterials(template.snapshot);
    const existing = mirroredEntities.get(entityKey);
    const localAabb =
      template.snapshot.localAabb ??
      (meshSourceHandle === undefined ? undefined : sourceAssetAabbs.get(meshSourceHandle));
    if (existing !== undefined) {
      existing.meshSourceHandle = meshSourceHandle;
      if (localAabb !== undefined) existing.localAabb = localAabb;
      if (existing.entity !== undefined && mirrorWorld.hasComponent(existing.entity, Transform)) {
        if (localMesh !== undefined) {
          mirrorWorld.set(existing.entity, MeshFilter, { assetHandle: localMesh } as never);
        }
        if (localMaterials.length > 0) {
          mirrorWorld.set(existing.entity, MeshRenderer, { materials: localMaterials } as never);
        }
        return false;
      }
    }
    if (localMesh === undefined || localMaterials.length === 0) {
      if (localAabb !== undefined && existing === undefined) {
        mirroredEntities.set(entityKey, {
          entity: undefined,
          meshSourceHandle,
          localAabb,
          worldMatrix: new Float32Array(IDENTITY_MAT4),
        });
      }
      return false;
    }
    const spawned = mirrorWorld.spawn(
      { component: Transform, data: {} as never },
      {
        component: GlobalTransform,
        data: { world: IDENTITY_MAT4, presentation: IDENTITY_MAT4 } as never,
      },
      { component: MeshFilter, data: { assetHandle: localMesh } as never },
      { component: MeshRenderer, data: { materials: localMaterials } as never },
      {
        component: Visibility,
        data: {
          state:
            template.snapshot.authorVisible === false
              ? VisibilityStateValue.hidden
              : VisibilityStateValue.visible,
        } as never,
      },
    );
    if (!spawned.ok) return false;
    mirroredEntities.set(entityKey, {
      entity: spawned.value,
      meshSourceHandle,
      localAabb,
      worldMatrix: existing?.worldMatrix ?? new Float32Array(IDENTITY_MAT4),
    });
    return true;
  };

  const applyPublishedEntityTransform = (record: MirroredEntity, slice: Float32Array): void => {
    record.worldMatrix.set(slice);
    if (record.entity === undefined) return;
    if (mirrorWorld.hasComponent(record.entity, Transform)) {
      mirrorWorld.set(record.entity, Transform, decomposeWorldMat4(record.worldMatrix) as never);
    }
    if (mirrorWorld.hasComponent(record.entity, GlobalTransform)) {
      mirrorWorld.set(record.entity, GlobalTransform, {
        world: record.worldMatrix,
        presentation: record.worldMatrix,
      } as never);
    }
  };

  const syncPacketScene = (packet: RenderPublication): void => {
    if (packet.baseline) {
      for (const record of mirroredEntities.values()) {
        if (record.entity !== undefined) mirrorWorld.despawn(record.entity);
      }
      mirroredEntities.clear();
    }
    for (let i = 0; i < packet.removed.length; i++) {
      const key = packet.removed[i];
      if (key === undefined) continue;
      const existing = mirroredEntities.get(key);
      if (existing !== undefined) {
        if (existing.entity !== undefined) mirrorWorld.despawn(existing.entity);
        mirroredEntities.delete(key);
      }
    }
    let spawnedAny = false;
    for (let i = 0; i + 1 < packet.upserts.length; i += 2) {
      const entityKey = packet.upserts[i];
      const tplIndex = packet.upserts[i + 1];
      if (entityKey === undefined || tplIndex === undefined) continue;
      const tpl = packet.templates[tplIndex];
      if (tpl !== undefined && syncEntityRow(entityKey, tpl)) spawnedAny = true;
    }
    if (spawnedAny) {
      propagateTransforms(mirrorWorld);
    }
    for (let i = 0; i < packet.transformEntities.length; i++) {
      const entityKey = packet.transformEntities[i];
      if (entityKey === undefined) continue;
      const record = mirroredEntities.get(entityKey);
      if (record === undefined) continue;
      applyPublishedEntityTransform(record, packet.transforms.subarray(i * 16, i * 16 + 16));
    }
    if (packet.metadata.lightFunctionAtlasSettings !== undefined) {
      setLightFunctionAtlasSettings(mirrorWorld, packet.metadata.lightFunctionAtlasSettings);
    }
    cameraEntity = syncCameraEntity(mirrorWorld, cameraEntity, packet.metadata);
    const nextLightSig = publishedLightsSignature(packet.metadata, sourceAssetHandles);
    if (nextLightSig !== lastLightSignature) {
      lastLightSignature = nextLightSig;
      lightEntities = replacePublishedLights(
        mirrorWorld,
        lightEntities,
        packet.metadata,
        sourceAssetHandles,
      );
    }
  };

  const recordDrawnMeshes = (frameId: number): void => {
    if (preparedMeshes.size === 0) return;
    const drawn = new Map<number, number>();
    for (const [entityKey, record] of mirroredEntities) {
      if (record.meshSourceHandle !== undefined) drawn.set(entityKey, record.meshSourceHandle);
    }
    drawnMeshByFrame.set(frameId, drawn);
    while (drawnMeshByFrame.size > 8) {
      const oldest = drawnMeshByFrame.keys().next().value;
      if (oldest === undefined) break;
      drawnMeshByFrame.delete(oldest);
    }
  };

  const drawPublished = (input: PublishedRenderFrameInput): ReturnType<Renderer['draw']> => {
    if (disposed || mirrorLease === undefined) {
      return err(makeKernelPublicationError('disposed', 'kernel published bridge is disposed'));
    }
    const decoded = decodeRenderPublication(input.publication, acceptedMetadata);
    if (!decoded.ok) return err(decoded.error as unknown as RenderError);
    const packet = decoded.value;
    if (packet.source !== identity.source || packet.epoch !== identity.epoch) {
      return err(makeKernelPublicationError('identity', 'publication identity mismatch'));
    }
    if (!packet.baseline && packet.base !== acceptedRevision) {
      return err(makeKernelPublicationError('base', 'publication base revision mismatch'));
    }
    if (packet.revision <= acceptedRevision && !packet.baseline) {
      return err(makeKernelPublicationError('revision', 'non-monotonic publication revision'));
    }
    acceptedRevision = packet.revision;
    acceptedMetadata = packet.metadata;
    syncPacketAssets(packet);
    syncPacketScene(packet);
    input.onPublicationAccepted?.({
      source: packet.source,
      epoch: packet.epoch,
      revision: packet.revision,
    });
    const featureFeedback = evaluatePublishedFeatureFeedback(
      packet,
      activeFeatures,
      lastDrawnFrameId + 1,
    );
    const drawn = baseRenderer.draw({
      source: mirrorLease,
      sampleTimeSeconds: packet.sampleTimeSeconds,
      ...(packet.temporalReset ? { temporalReset: true } : {}),
    });
    if (drawn.ok) {
      const displayFrameId = input.displayFrameId ?? drawn.value.frameId;
      lastDrawnFrameId = displayFrameId;
      recordDrawnMeshes(drawn.value.frameId);
      gpuHit?.notifyFrameDrawn(displayFrameId);
      for (const row of featureFeedback) {
        input.onFeatureSourceSubmitted?.(row.identity, row.feedback);
      }
      if (featureFeedback.length > 0) {
        input.onFeatureSourceCompleted?.(
          {
            frameId: drawn.value.frameId,
            deviceGeneration: drawn.value.deviceGeneration,
            ...(drawn.value.graphGeneration === undefined
              ? {}
              : { graphGeneration: drawn.value.graphGeneration }),
          },
          Promise.resolve(ok([])),
          () => {},
        );
      }
    }
    return drawn;
  };

  const levelHost: PublishedLevelHost = {
    retainAsset(reqIdentity, asset) {
      if (reqIdentity.source !== identity.source || reqIdentity.epoch !== identity.epoch) {
        return err(
          new RenderPublicationError({
            reason: 'identity',
            subject: 'closed-level asset identity mismatch',
          }),
        );
      }
      const key = `${asset.handle}:${asset.revision}`;
      const value =
        'value' in asset
          ? asset.value
          : (levelAssets.get(key)?.value ??
            preparedMeshes.get(key)?.mesh ??
            sourceAssetValues.get(asset.handle));
      if (value === undefined) {
        return err(
          new RenderPublicationError({
            reason: 'shape',
            subject: `closed-level asset ${key} payload is unavailable`,
          }),
        );
      }
      const entry = { value, current: true };
      levelAssets.set(key, entry);
      levelAssetsByHandle.set(asset.handle, value);
      return ok({
        value,
        isCurrent: () => !disposed && entry.current,
        release: () => {
          entry.current = false;
          if (levelAssets.get(key) === entry) levelAssets.delete(key);
          if (levelAssetsByHandle.get(asset.handle) === value) {
            levelAssetsByHandle.delete(asset.handle);
          }
        },
      } as unknown as ClosedLevelAssetHold);
    },
    installPrograms(programs) {
      installPublicationPrograms(assets, programs);
    },
    prepareLevel(input: PublishedLevelMeshInput): PublishedLevelPreparation {
      if (disposed) throw new StagedMeshSourceError({ reason: 'session' });
      const stagedEntities: EntityHandle[] = [];
      const stagedKeys: number[] = [];
      let prepared = false;
      let retired = false;
      const setEntitiesVisible = (visible: boolean): void => {
        const state = visible ? VisibilityStateValue.visible : VisibilityStateValue.hidden;
        for (const entity of stagedEntities) {
          if (mirrorWorld.hasComponent(entity, Visibility))
            mirrorWorld.set(entity, Visibility, { state } as never);
        }
        for (const key of stagedKeys) {
          const rec = stagedEntityBounds.get(key);
          if (rec !== undefined) rec.visible = visible;
        }
      };
      const stageRows = (): void => {
        for (const chunk of input.chunks) {
          for (const row of chunk) {
            const meshHandle = row.assetHandle;
            if (meshHandle === undefined) continue;
            const assetRes = input.content.read<Asset>(meshHandle);
            if (!assetRes.ok) continue;
            const localAabb =
              row.localAabb ??
              ((assetRes.value as { readonly kind?: string }).kind === 'mesh'
                ? computeLocalAabbFromMesh(assetRes.value as MeshAsset)
                : undefined);
            const worldMat = new Float32Array(row.transform.world);
            if (localAabb !== undefined) {
              stagedEntityBounds.set(row.entityKey, {
                localAabb,
                worldMatrix: worldMat,
                visible: false,
              });
              stagedKeys.push(row.entityKey);
            }
            const localMesh = registerPublishedAsset(assets, assetRes.value);
            if (localMesh === undefined) continue;
            const matAsset = materialSnapshotToAsset(row.materials[0]?.snapshot);
            const localMat =
              matAsset === undefined
                ? ensureFallbackMaterial()
                : registerPublishedAsset(assets, matAsset);
            if (localMat === undefined) {
              assets.release(localMesh);
              continue;
            }
            const spawned = mirrorWorld.spawn(
              {
                component: Transform,
                data: { pos: [worldMat[12] ?? 0, worldMat[13] ?? 0, worldMat[14] ?? 0] } as never,
              },
              {
                component: GlobalTransform,
                data: { world: worldMat, presentation: worldMat } as never,
              },
              { component: MeshFilter, data: { assetHandle: localMesh } as never },
              { component: MeshRenderer, data: { materials: [localMat] } as never },
              { component: Visibility, data: { state: VisibilityStateValue.hidden } as never },
            );
            assets.release(localMesh);
            if (matAsset !== undefined) assets.release(localMat);
            if (spawned.ok) stagedEntities.push(spawned.value);
          }
        }
      };
      return {
        isCurrent: () =>
          !disposed && !retired && input.isCurrent() && input.content.matchesCurrent(),
        step() {
          if (!prepared) {
            stageRows();
            prepared = true;
          }
          return true;
        },
        retireStep() {
          retired = true;
          for (const entity of stagedEntities) {
            mirrorWorld.despawn(entity);
          }
          stagedEntities.length = 0;
          for (const key of stagedKeys) {
            stagedEntityBounds.delete(key);
          }
          stagedKeys.length = 0;
          return true;
        },
        select(active: boolean) {
          if (retired || !input.isCurrent()) {
            throw new StagedMeshSourceError({ reason: 'view-obsolete' });
          }
          setEntitiesVisible(active);
          return () => setEntitiesVisible(!active);
        },
      } as unknown as PublishedLevelPreparation;
    },
  };

  const reservePublishedMeshTransfer = (
    bytes: number,
  ): Result<PublishedMeshTransferReservation, DynamicGeometryError> => {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      return err(
        new DynamicGeometryError(
          'dynamic-geometry-invalid',
          'mesh transfer reservation is a non-negative byte count',
          'pass a valid byte count',
        ),
      );
    }
    const used = reservedBytes + preparedBytes;
    if (used + bytes > budgetBytes) {
      return err(
        new DynamicGeometryError(
          'dynamic-geometry-budget-exceeded',
          'mesh transfer fits within dynamic geometry budget',
          'release existing meshes before reserving more bytes',
          {
            reason: 'mesh-bytes',
            used,
            requested: bytes,
            limit: budgetBytes,
            actual: used + bytes,
          },
        ),
      );
    }
    reservedBytes += bytes;
    let released = false;
    return ok({
      bytes,
      release() {
        if (released) return;
        released = true;
        reservedBytes = Math.max(0, reservedBytes - bytes);
      },
    });
  };

  const preparePublishedMeshResidency = async (
    input: PublishedMeshPreparation,
    _ownership: 'received' | 'shared',
    options?: PublishedMeshPreparationOptions,
  ): Promise<Result<PreparedPublishedMeshResidency, DynamicGeometryError>> => {
    if (
      disposed ||
      input.source !== identity.source ||
      input.epoch !== identity.epoch ||
      options?.signal?.aborted
    ) {
      return err(
        new DynamicGeometryError(
          'dynamic-geometry-gpu-not-ready',
          'mesh preparation targets an active publication session',
          'retry on the active session',
        ),
      );
    }
    const bytes = estimateMeshBytes(input.mesh);
    const generation = currentDeviceGeneration();
    const key = `${input.meshHandle}:${input.revision}`;
    const record: PreparedMeshRecord = {
      key,
      meshHandle: input.meshHandle,
      revision: input.revision,
      bytes,
      mesh: input.mesh,
      deviceGeneration: generation,
      released: false,
    };
    preparedBytes += bytes;
    preparedMeshes.set(key, record);
    latestPreparedByHandle.set(input.meshHandle, record);
    let consumed = false;
    const lease: PreparedPublishedMeshResidency = {
      deviceGeneration: generation,
      isCurrent: () => !disposed && !record.released && currentDeviceGeneration() === generation,
      release(evict = true) {
        if (record.released) return;
        record.released = true;
        preparedBytes = Math.max(0, preparedBytes - record.bytes);
        if (evict) {
          if (preparedMeshes.get(key) === record) preparedMeshes.delete(key);
          if (latestPreparedByHandle.get(record.meshHandle) === record) {
            latestPreparedByHandle.delete(record.meshHandle);
          }
        }
      },
      consumeRecordStage(frame: FrameReceipt, entity: number) {
        if (consumed || record.released || frame.deviceGeneration !== generation) return undefined;
        const drawn = drawnMeshByFrame.get(frame.frameId);
        if (drawn?.get(entity) !== record.meshHandle) return undefined;
        consumed = true;
        return 'cpu';
      },
      recordStageLane(frame: FrameReceipt, entity: number) {
        if (record.released || frame.deviceGeneration !== generation) return ok(undefined);
        const drawn = drawnMeshByFrame.get(frame.frameId);
        return ok(drawn?.get(entity) === record.meshHandle ? 'cpu' : undefined);
      },
    };
    return ok(lease);
  };

  const wrappedRenderer = new Proxy(baseRenderer, {
    get(target, prop, receiver) {
      if (prop === 'draw') {
        return (input: RenderFrameInput | PublishedRenderFrameInput) =>
          'publication' in input ? drawPublished(input) : target.draw(input);
      }
      if (prop === 'drawScheduled') {
        return async (
          input: PublishedRenderFrameInput,
          schedule: {
            readonly signal?: AbortSignal;
            readonly isCurrent?: () => boolean;
            checkpoint(): Promise<void>;
          },
        ) => {
          await schedule.checkpoint();
          if (schedule.signal?.aborted || schedule.isCurrent?.() === false) {
            return err(makeKernelPublicationError('disposed', 'scheduled draw aborted'));
          }
          return drawPublished(input);
        };
      }
      if (prop === 'bounds') {
        return (reqIdentity: RenderPublicationIdentity, entity: number) => {
          if (reqIdentity.source !== identity.source || reqIdentity.epoch !== identity.epoch) {
            return undefined;
          }
          const record = mirroredEntities.get(entity);
          if (record?.localAabb !== undefined) {
            return transformAabb(record.localAabb, record.worldMatrix);
          }
          const staged = stagedEntityBounds.get(entity);
          if (staged?.visible) {
            return transformAabb(staged.localAabb, staged.worldMatrix);
          }
          return undefined;
        };
      }
      if (prop === 'requestViewportHit' && gpuHit !== undefined) {
        return (request: ViewportHitRequest, signal?: AbortSignal) => gpuHit.pick(request, signal);
      }
      if (prop === 'reservePublishedMeshTransfer') return reservePublishedMeshTransfer;
      if (prop === 'preparePublishedMeshResidency') return preparePublishedMeshResidency;
      if (prop === 'inspect') {
        return (options?: Parameters<Renderer['inspect']>[0]) => {
          const snapshot = target.inspect(options);
          const caps = snapshot.capabilities as
            | { readonly backendKind?: string; readonly compute?: boolean }
            | undefined;
          if (caps !== undefined && caps.compute === undefined) {
            return {
              ...snapshot,
              capabilities: {
                ...caps,
                compute: caps.backendKind === 'webgpu',
              },
            };
          }
          return snapshot;
        };
      }
      if (prop === 'dispose') {
        return async () => {
          if (!disposed) {
            disposed = true;
            gpuHit?.dispose();
            mirrorLease?.dispose();
            for (const sourceHandle of [...sourceAssetHandles.keys()]) {
              releaseSourceAsset(sourceHandle);
            }
            for (const localMat of publishedMaterialHandles.values()) assets.release(localMat);
            publishedMaterialHandles.clear();
            if (fallbackMaterialHandle !== undefined) {
              assets.release(fallbackMaterialHandle);
              fallbackMaterialHandle = undefined;
            }
            preparedMeshes.clear();
            latestPreparedByHandle.clear();
            drawnMeshByFrame.clear();
            for (const entry of levelAssets.values()) entry.current = false;
            levelAssets.clear();
            levelAssetsByHandle.clear();
            stagedEntityBounds.clear();
            mirroredEntities.clear();
          }
          return target.dispose();
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return { renderer: wrappedRenderer, levelHost };
}
