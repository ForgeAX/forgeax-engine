// Synchronizes ECS opaque meshes into `SceneVelocityKernelFeature` with per-entity previous
// world matrices and displacement-invalidity detection (`SCENE_VELOCITY_INVALID_MOTION`).

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { copyMeshAttribute } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import type {
  BufferId,
  KernelAssetApi,
  MeshId,
  SceneVelocityDrawItem,
  SceneVelocityKernelFeatureHandle,
  TextureId,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset, MeshAsset, MeshLodLevel } from '@forgeax/engine-types';
import { CAMERA_PROJECTION_ORTHOGRAPHIC, Camera } from '../components/camera';
import { Instances } from '../components/instances';
import { Lines } from '../components/lines';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { Points } from '../components/points';
import { Visibility } from '../components/visibility';
import { lodDraws, sphereProjectedHeight } from '../scene/visibility/lod-selector';
import { writePoseMatrixAt } from './ecs-extract';
import { isSingleLayerMediumMaterialAsset } from './ecs-medium-surface-wgsl';
import type { PublishedSkinPalette } from './ecs-skin-sync';

const GPU_BUF_VERTEX = 0x20;
const GPU_BUF_INDEX = 0x10;
const GPU_BUF_COPY_DST = 0x08;
const GPU_BUF_UNIFORM = 0x40;
const GPU_BUF_STORAGE = 0x80;
const SKIN_UNIFORM_MAX_JOINTS = 255;
const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export interface EcsSceneVelocitySyncOptions {
  readonly lookupTextureId?: ((handle: AssetHandle) => TextureId | undefined) | undefined;
  readonly supportsCompute?: boolean | undefined;
  /** The skin palette sync's published palette; skinned velocity draws read it. */
  readonly skinPalette?: ((entity: EntityHandle) => PublishedSkinPalette | undefined) | undefined;
}

interface AssetSnapshotLike {
  read<T>(handle: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryLike {
  revision(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotLike } | { readonly ok: false };
  findByGuid?(guid: string): AssetHandle | undefined;
}

export interface VelocityMeshRecordLike {
  readonly meshId: MeshId;
  readonly skinned: boolean;
  readonly indexCount: number;
  readonly vertexCount: number;
  readonly isUint32Index: boolean;
  readonly hasSplitStreams?: boolean | undefined;
  readonly hasExternalVb?: boolean | undefined;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
}

interface CachedVelocitySubmesh {
  readonly indexOffset: number;
  readonly indexCount: number;
  readonly materialSlot: number;
  readonly defaultMaterial?: AssetHandle | undefined;
}

interface CachedMeshBuf {
  readonly revision: number;
  readonly meshId?: MeshId | undefined;
  readonly vertexBuf: BufferId | undefined;
  readonly vertexCount: number;
  readonly indexBuf: BufferId | undefined;
  readonly indexCount: number;
  readonly isUint32: boolean;
  readonly localAabb: Float32Array;
  readonly lods: readonly MeshLodLevel[] | undefined;
  readonly lodHysteresis: number;
  readonly defaultMaterial0?: AssetHandle | undefined;
  readonly submeshes?: readonly CachedVelocitySubmesh[] | undefined;
  maskedVertexBuf?: BufferId | undefined;
  skinnedMeshId?: MeshId | undefined;
  skinnedVertexBuf?: BufferId | undefined;
}

function readSlotDefaultMaterial(mesh: MeshAsset, slotIdx: number): AssetHandle | undefined {
  const def = mesh.materialSlots?.[slotIdx]?.defaultMaterial;
  return typeof def === 'number' && def > 0 ? (def as unknown as AssetHandle) : undefined;
}

function extractVelocityMeshSubmeshMeta(mesh: MeshAsset): {
  readonly defaultMaterial0?: AssetHandle | undefined;
  readonly submeshes?: readonly CachedVelocitySubmesh[] | undefined;
} {
  const firstSlot = mesh.submeshes?.[0]?.materialSlot ?? 0;
  const defaultMaterial0 = readSlotDefaultMaterial(mesh, firstSlot);
  const submeshes =
    mesh.submeshes !== undefined && mesh.submeshes.length > 1
      ? mesh.submeshes.map((sub, i) => {
          const materialSlot = sub.materialSlot ?? i;
          const defaultMaterial = readSlotDefaultMaterial(mesh, materialSlot);
          return {
            indexOffset: sub.indexOffset,
            indexCount: sub.indexCount,
            materialSlot,
            ...(defaultMaterial !== undefined ? { defaultMaterial } : {}),
          };
        })
      : undefined;
  return {
    ...(defaultMaterial0 !== undefined ? { defaultMaterial0 } : {}),
    ...(submeshes !== undefined ? { submeshes } : {}),
  };
}

function resolveVelocityMaterialHandle(
  mrMaterials: readonly AssetHandle[] | undefined,
  slotIdx: number,
  defaultMaterial: AssetHandle | undefined,
): AssetHandle | undefined {
  const explicit = mrMaterials?.[slotIdx];
  if (explicit !== undefined && Number(explicit) > 0) return explicit;
  return defaultMaterial;
}

interface EntitySkinVelocityState {
  bufs: [BufferId, BufferId];
  capacityJoints: number;
  /** Buffer the next write targets; the other holds the current palette. */
  parity: 0 | 1;
  hasPrev: boolean;
  /** Published palette revision in the last written buffer. */
  revision: number;
  /** Both buffers hold that revision. */
  settled: boolean;
}

interface EntityInstanceVelocityState {
  buffer: BufferId;
  capacityInstances: number;
  prevTransforms: Float32Array;
  prevCount: number;
}

function resolveVelocityLodHandle(
  world: World,
  registry: AssetRegistryLike,
  ref: MeshLodLevel['mesh'],
): AssetHandle | undefined {
  if (typeof ref === 'number') return ref > 0 ? (ref as AssetHandle) : undefined;
  const guid = typeof ref === 'string' ? ref : AssetGuid.format(ref);
  const direct = registry.findByGuid?.(guid);
  if (direct !== undefined) return direct;
  const owner = (world as { readonly assets?: Parameters<typeof runtimeAssetReference>[0] }).assets;
  if (owner === undefined) return undefined;
  const resolved = runtimeAssetReference(owner, guid);
  return resolved === undefined ? undefined : (resolved as AssetHandle);
}

function computePositionsAabb(positions: Float32Array, existing?: ArrayLike<number>): Float32Array {
  if (existing !== undefined && existing.length >= 6) {
    return Float32Array.of(
      existing[0] ?? -1,
      existing[1] ?? -1,
      existing[2] ?? -1,
      existing[3] ?? 1,
      existing[4] ?? 1,
      existing[5] ?? 1,
    );
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const x = positions[i] ?? 0;
    const y = positions[i + 1] ?? 0;
    const z = positions[i + 2] ?? 0;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return Float32Array.of(-1, -1, -1, 1, 1, 1);
  return Float32Array.of(minX, minY, minZ, maxX, maxY, maxZ);
}

interface VelocityLodCamera {
  readonly posX: number;
  readonly posY: number;
  readonly posZ: number;
  readonly projection: 'perspective' | 'orthographic';
  readonly fov: number;
  readonly orthoHeight: number;
}

function extractVelocityLodCamera(
  world: World,
  scratch: Float32Array,
): VelocityLodCamera | undefined {
  const q = world.query({ read: [Camera], optional: [Transform, GlobalTransform] });
  if (!q.ok) return undefined;
  let out: VelocityLodCamera | undefined;
  q.value.forEach((row) => {
    if (out !== undefined) return;
    const cam = row.get(Camera);
    writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), scratch, 0);
    const ortho = cam.projection === CAMERA_PROJECTION_ORTHOGRAPHIC;
    out = {
      posX: scratch[12] ?? 0,
      posY: scratch[13] ?? 0,
      posZ: scratch[14] ?? 0,
      projection: ortho ? 'orthographic' : 'perspective',
      fov: cam.fov > 0 ? cam.fov : (60 * Math.PI) / 180,
      orthoHeight: Math.abs(cam.top - cam.bottom),
    };
  });
  return out;
}

function computeVelocityLodProjectedHeight(
  aabb: Float32Array,
  world: Float32Array,
  cam: VelocityLodCamera,
): number {
  const halfX = Math.abs((aabb[3] ?? 0) - (aabb[0] ?? 0)) * 0.5;
  const halfY = Math.abs((aabb[4] ?? 0) - (aabb[1] ?? 0)) * 0.5;
  const halfZ = Math.abs((aabb[5] ?? 0) - (aabb[2] ?? 0)) * 0.5;
  const wx =
    Math.abs(world[0] ?? 0) * halfX +
    Math.abs(world[4] ?? 0) * halfY +
    Math.abs(world[8] ?? 0) * halfZ;
  const wy =
    Math.abs(world[1] ?? 0) * halfX +
    Math.abs(world[5] ?? 0) * halfY +
    Math.abs(world[9] ?? 0) * halfZ;
  const wz =
    Math.abs(world[2] ?? 0) * halfX +
    Math.abs(world[6] ?? 0) * halfY +
    Math.abs(world[10] ?? 0) * halfZ;
  const cx = ((aabb[0] ?? 0) + (aabb[3] ?? 0)) * 0.5;
  const cy = ((aabb[1] ?? 0) + (aabb[4] ?? 0)) * 0.5;
  const cz = ((aabb[2] ?? 0) + (aabb[5] ?? 0)) * 0.5;
  const dx =
    (world[0] ?? 0) * cx +
    (world[4] ?? 0) * cy +
    (world[8] ?? 0) * cz +
    (world[12] ?? 0) -
    cam.posX;
  const dy =
    (world[1] ?? 0) * cx +
    (world[5] ?? 0) * cy +
    (world[9] ?? 0) * cz +
    (world[13] ?? 0) -
    cam.posY;
  const dz =
    (world[2] ?? 0) * cx +
    (world[6] ?? 0) * cy +
    (world[10] ?? 0) * cz +
    (world[14] ?? 0) -
    cam.posZ;
  return sphereProjectedHeight(
    Math.hypot(wx, wy, wz),
    Math.hypot(dx, dy, dz),
    cam.projection,
    cam.fov,
    cam.orthoHeight,
  );
}

function getWorldAssetRegistry(world: World): AssetRegistryLike | undefined {
  const candidate = (world as unknown as { readonly assets?: unknown }).assets;
  if (
    candidate !== undefined &&
    candidate !== null &&
    typeof (candidate as AssetRegistryLike).snapshot === 'function'
  ) {
    return candidate as AssetRegistryLike;
  }
  return undefined;
}

function readAsset<T>(registry: AssetRegistryLike, handle: AssetHandle): T | undefined {
  const snapRes = registry.snapshot(handle);
  if (!snapRes.ok) return undefined;
  const snap = snapRes.value;
  try {
    const readRes = snap.read<T>(Number(handle));
    return readRes.ok ? readRes.value : undefined;
  } finally {
    snap.dispose();
  }
}

function writeTrsMatrix(
  pos: ArrayLike<number>,
  quat: ArrayLike<number>,
  scale: ArrayLike<number>,
  out: Float32Array,
): void {
  const x = quat[0] ?? 0;
  const y = quat[1] ?? 0;
  const z = quat[2] ?? 0;
  const w = quat[3] ?? 1;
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
  const sx = scale[0] ?? 1;
  const sy = scale[1] ?? 1;
  const sz = scale[2] ?? 1;
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = pos[0] ?? 0;
  out[13] = pos[1] ?? 0;
  out[14] = pos[2] ?? 0;
  out[15] = 1;
}

function readPositions(mesh: MeshAsset): Float32Array {
  const attr =
    mesh.attributeStorage === 'interleaved'
      ? copyMeshAttribute(mesh, 'position')
      : mesh.attributes?.position;
  if (attr instanceof Float32Array && attr.length >= 3) return attr;
  const vertexCount = Math.floor(mesh.vertices.length / 3);
  const stride = vertexCount > 0 ? Math.floor(mesh.vertices.length / vertexCount) : 3;
  const out = new Float32Array(vertexCount * 3);
  for (let i = 0; i < vertexCount; i++) {
    out.set(mesh.vertices.subarray(i * stride, i * stride + 3), i * 3);
  }
  return out;
}

function matricesDiffer(a: ArrayLike<number>, b: ArrayLike<number>, length = 16): boolean {
  for (let i = 0; i < length; i++) {
    if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 1e-6) return true;
  }
  return false;
}

interface CachedMaterialFlags {
  readonly revision: number;
  readonly transparentOrNoDepthWrite: boolean;
  readonly untrackedDisplacement: boolean;
  readonly reactive: number;
  readonly alphaCutoff: number;
  readonly baseColorAlpha: number;
  readonly baseColorTexHandle: AssetHandle | undefined;
  readonly alphaMaskTexHandle: AssetHandle | undefined;
  readonly alphaTextureChannel: number;
  readonly uvTransform: readonly [number, number, number, number, number, number] | undefined;
  readonly flipY: boolean;
  readonly cullMode: 'back' | 'front' | 'none';
}

const DEFAULT_MATERIAL_FLAGS: CachedMaterialFlags = Object.freeze({
  revision: -1,
  transparentOrNoDepthWrite: false,
  untrackedDisplacement: false,
  reactive: 0,
  alphaCutoff: 0,
  baseColorAlpha: 1,
  baseColorTexHandle: undefined,
  alphaMaskTexHandle: undefined,
  alphaTextureChannel: 3,
  uvTransform: undefined,
  flipY: false,
  cullMode: 'back',
});

function readNumericScalar(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return fallback;
}

function readTextureAssetHandle(value: unknown): AssetHandle | undefined {
  if (typeof value === 'number' && value > 0) return value as AssetHandle;
  if (value !== null && typeof value === 'object' && 'texture' in value) {
    const tex = (value as { readonly texture?: unknown }).texture;
    if (typeof tex === 'number' && tex > 0) return tex as AssetHandle;
  }
  return undefined;
}

function hasAnimatedUvScroll(vals: Readonly<Record<string, unknown>>): boolean {
  const candidates = [vals.uvScroll, vals.uvScrollSpeed, vals.textureScroll, vals.uvVelocity];
  for (const c of candidates) {
    if (typeof c === 'number' && Math.abs(c) > 1e-6) return true;
    if (c !== null && c !== undefined && typeof c === 'object' && 'length' in c) {
      const arr = c as ArrayLike<number>;
      for (let i = 0; i < arr.length; i++) {
        if (Math.abs(arr[i] ?? 0) > 1e-6) return true;
      }
    }
  }
  return false;
}

/**
 * Computes the temporal reactivity weight `[0, 1]` of an opaque/masked material for
 * scene velocity encoding. Stationary emissive, alpha-hashed, and alpha-cutout surfaces
 * are NOT reactive (matching `9f09ae2490~1` `pbr-temporal.wgsl` / `unlit.wgsl`); only
 * explicit material reactivity or animated UV scroll opts a draw into responsive AA.
 */
export function computeMaterialVelocityReactivity(mat: MaterialAsset | undefined): number {
  if (mat === undefined) return 0;
  const vals = (mat.values as Readonly<Record<string, unknown>> | undefined) ?? {};
  let reactive = 0;

  const explicit = Math.max(
    readNumericScalar(vals.reactive, 0),
    readNumericScalar(vals.temporalReactive, 0),
  );
  if (explicit > 0) reactive = Math.max(reactive, Math.min(1, explicit));

  if (hasAnimatedUvScroll(vals)) {
    reactive = Math.max(reactive, 0.85);
  }

  return Math.max(0, Math.min(1, reactive));
}

function readMaterialAlphaCutoff(mat: MaterialAsset | undefined): number {
  if (mat === undefined) return 0;
  const vals = (mat.values as Readonly<Record<string, unknown>> | undefined) ?? {};
  const cutoff = readNumericScalar(vals.alphaCutoff, 0);
  if (cutoff > 0) return cutoff;
  if ('alphaMode' in mat && (mat as { readonly alphaMode?: unknown }).alphaMode === 'mask') {
    return 0.5;
  }
  return 0;
}

function readMaterialBaseColorAlpha(vals: Readonly<Record<string, unknown>>): number {
  const raw = vals.baseColor;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const seq = raw as ArrayLike<number>;
    if (seq.length >= 4) {
      const a = Number(seq[3]);
      if (Number.isFinite(a)) return Math.max(0, Math.min(1, a));
    }
  }
  return 1;
}

function readMaterialCullMode(mat: MaterialAsset | undefined): 'back' | 'front' | 'none' {
  if (mat === undefined) return 'back';
  const rs = mat.passes?.[0]?.renderState as { readonly cullMode?: unknown } | undefined;
  const rawCull = rs?.cullMode;
  if (rawCull === 'none' || rawCull === 'front' || rawCull === 'back') return rawCull;
  if ('doubleSided' in mat && (mat as { readonly doubleSided?: unknown }).doubleSided === true) {
    return 'none';
  }
  return 'back';
}

const UV_TRANSFORM_TEXTURE_KEYS = [
  'baseColorTexture',
  'albedoTexture',
  'alphaTexture',
  'displacementTexture',
  'normalTexture',
  'bumpTexture',
  'metallicRoughnessTexture',
  'occlusionTexture',
] as const;

function findMaterialUvTransformConfig(vals: Readonly<Record<string, unknown>>):
  | {
      readonly scale?: readonly [number, number];
      readonly offset?: readonly [number, number];
      readonly rotation?: number;
    }
  | undefined {
  for (let i = 0; i < UV_TRANSFORM_TEXTURE_KEYS.length; i++) {
    const candidate = vals[UV_TRANSFORM_TEXTURE_KEYS[i] as string];
    if (candidate === null || candidate === undefined) continue;
    if (typeof candidate !== 'object' || !('coordinates' in candidate)) return undefined;
    return (
      candidate as {
        readonly coordinates?: {
          readonly transform?: {
            readonly scale?: readonly [number, number];
            readonly offset?: readonly [number, number];
            readonly rotation?: number;
          };
        };
      }
    ).coordinates?.transform;
  }
  return undefined;
}

function readMaterialUvTransform(
  vals: Readonly<Record<string, unknown>>,
): readonly [number, number, number, number, number, number] | undefined {
  const xf = findMaterialUvTransformConfig(vals);
  if (xf === undefined) return undefined;
  const sx = xf.scale?.[0] ?? 1;
  const sy = xf.scale?.[1] ?? 1;
  const ox = xf.offset?.[0] ?? 0;
  const oy = xf.offset?.[1] ?? 0;
  const rot = xf.rotation ?? 0;
  if (sx === 1 && sy === 1 && ox === 0 && oy === 0 && rot === 0) return undefined;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  return [sx * c, sx * s, s === 0 ? 0 : -sy * s, sy * c, ox, oy];
}

function canCoalesceOpaqueVelocityDraw(
  prev: SceneVelocityDrawItem | undefined,
  curr: SceneVelocityDrawItem | undefined,
): boolean {
  if (prev === undefined || curr === undefined) return false;
  if (prev.alphaCutoff !== undefined || curr.alphaCutoff !== undefined) return false;
  if (prev.firstIndex === undefined || prev.firstIndex + prev.indexCount !== curr.firstIndex) {
    return false;
  }
  return (
    prev.meshId === curr.meshId &&
    prev.vertexBuf === curr.vertexBuf &&
    prev.indexBuf === curr.indexBuf &&
    prev.currModel === curr.currModel &&
    prev.cullMode === curr.cullMode &&
    prev.writeVelocity === curr.writeVelocity &&
    prev.motionValid === curr.motionValid &&
    prev.reactive === curr.reactive &&
    prev.currJointsBuf === curr.currJointsBuf &&
    prev.instanceBuf === curr.instanceBuf
  );
}

function readMaterialAlphaMaskTexture(vals: Readonly<Record<string, unknown>>): {
  readonly alphaMaskTexHandle: AssetHandle | undefined;
  readonly alphaTextureChannel: number;
} {
  const alphaTexHandle = readTextureAssetHandle(vals.alphaTexture);
  const usesVertexDispBinding =
    readNumericScalar(vals.displacementMode, 0) === 0 &&
    vals.displacementTexture !== undefined &&
    vals.displacementTexture !== null;
  const hasOccTex =
    readTextureAssetHandle(
      vals.occlusionTexture ??
        (usesVertexDispBinding ? undefined : vals.displacementTexture) ??
        vals.heightTexture ??
        vals.diffuseTransmissionTexture,
    ) !== undefined;
  const useAlphaOnOcc = alphaTexHandle !== undefined && !hasOccTex;
  const alphaTextureChannel = Math.max(
    0,
    Math.min(3, Math.round(readNumericScalar(vals.alphaChannel, 3))),
  );
  return {
    alphaMaskTexHandle: useAlphaOnOcc ? alphaTexHandle : undefined,
    alphaTextureChannel,
  };
}

function readUvs(mesh: MeshAsset, vertexCount: number): Float32Array {
  const attr =
    mesh.attributeStorage === 'interleaved' ? copyMeshAttribute(mesh, 'uv') : mesh.attributes?.uv;
  if (attr instanceof Float32Array && attr.length >= vertexCount * 2) return attr;
  return new Float32Array(vertexCount * 2);
}

function resolveSkinWeightScale(weightsAttr: ArrayLike<number>): number {
  if (weightsAttr instanceof Uint8Array) return 1 / 255;
  if (weightsAttr instanceof Uint16Array) return 1 / 65535;
  return 1;
}

function readSkinnedVertex80(mesh: MeshAsset): Float32Array | undefined {
  const positions = readPositions(mesh);
  const vertexCount = Math.floor(positions.length / 3);
  if (vertexCount <= 0) return undefined;
  const jointsAttr =
    mesh.attributeStorage === 'interleaved'
      ? copyMeshAttribute(mesh, 'skinIndex')
      : mesh.attributes?.skinIndex;
  const weightsAttr =
    mesh.attributeStorage === 'interleaved'
      ? copyMeshAttribute(mesh, 'skinWeight')
      : mesh.attributes?.skinWeight;
  if (
    jointsAttr === undefined ||
    weightsAttr === undefined ||
    jointsAttr instanceof ArrayBuffer ||
    weightsAttr instanceof ArrayBuffer
  ) {
    return undefined;
  }
  const wScale = resolveSkinWeightScale(weightsAttr);
  const out = new Float32Array(vertexCount * 20);
  for (let i = 0; i < vertexCount; i++) {
    const dst = i * 20;
    const p = i * 3;
    const s = i * 4;
    out[dst] = positions[p] ?? 0;
    out[dst + 1] = positions[p + 1] ?? 0;
    out[dst + 2] = positions[p + 2] ?? 0;
    out[dst + 12] = jointsAttr[s] ?? 0;
    out[dst + 13] = jointsAttr[s + 1] ?? 0;
    out[dst + 14] = jointsAttr[s + 2] ?? 0;
    out[dst + 15] = jointsAttr[s + 3] ?? 0;
    out[dst + 16] = (weightsAttr[s] ?? 0) * wScale;
    out[dst + 17] = (weightsAttr[s + 1] ?? 0) * wScale;
    out[dst + 18] = (weightsAttr[s + 2] ?? 0) * wScale;
    out[dst + 19] = (weightsAttr[s + 3] ?? 0) * wScale;
  }
  return out;
}

function readMaterialPassQueue(mat: MaterialAsset): number | undefined {
  if ('queue' in mat && typeof mat.queue === 'number') return mat.queue;
  const pass0 = mat.passes?.[0] as
    | { readonly queue?: unknown; readonly renderState?: { readonly queue?: unknown } }
    | undefined;
  if (typeof pass0?.queue === 'number') return pass0.queue;
  return typeof pass0?.renderState?.queue === 'number' ? pass0.renderState.queue : undefined;
}

function isMaterialTransmissive(mat: MaterialAsset): boolean {
  const vals = mat.values as Readonly<Record<string, unknown>> | undefined;
  return vals !== undefined && typeof vals.transmission === 'number' && vals.transmission > 0;
}

function isMaterialTransparentOrNoDepthWrite(mat: MaterialAsset | undefined): boolean {
  if (mat === undefined) return false;
  if (isSingleLayerMediumMaterialAsset(mat)) return true;
  const queue = readMaterialPassQueue(mat);
  if (queue !== undefined && queue >= 3000) return true;
  if ('alphaMode' in mat && (mat.alphaMode === 'blend' || mat.alphaMode === 'premultiplied')) {
    return true;
  }
  const rs = mat.passes?.[0]?.renderState;
  if (rs !== undefined && (rs.depthWriteEnabled === false || rs.blend !== undefined)) {
    return true;
  }
  return isMaterialTransmissive(mat);
}

function hasMaterialUntrackedDisplacement(mat: MaterialAsset | undefined): boolean {
  if (mat === undefined) return false;
  const vals = mat.values as Readonly<Record<string, unknown>> | undefined;
  if (vals === undefined) return false;
  const hasTex = vals.displacementTexture !== undefined && vals.displacementTexture !== null;
  const scale = typeof vals.displacementScale === 'number' ? vals.displacementScale : 0;
  const bias = typeof vals.displacementBias === 'number' ? vals.displacementBias : 0;
  return hasTex && (Math.abs(scale) > 1e-6 || Math.abs(bias) > 1e-6);
}

function readVelocityRowModelMatrix(
  gt: { readonly world?: ArrayLike<number> } | undefined,
  tr:
    | {
        readonly pos: ArrayLike<number>;
        readonly quat: ArrayLike<number>;
        readonly scale: ArrayLike<number>;
      }
    | undefined,
): Float32Array {
  const currModel = new Float32Array(16);
  if (gt?.world !== undefined && gt.world.length >= 16) {
    for (let i = 0; i < 16; i++) currModel[i] = Number(gt.world[i] ?? 0);
  } else if (tr !== undefined) {
    writeTrsMatrix(tr.pos, tr.quat, tr.scale, currModel);
  } else {
    currModel[0] = 1;
    currModel[5] = 1;
    currModel[10] = 1;
    currModel[15] = 1;
  }
  return currModel;
}

function buildMeshVelocityDrawBase(
  meshBuf: CachedMeshBuf,
  currModel: Float32Array,
  prevModel: Float32Array,
  writeVelocity: boolean,
  motionValid: boolean,
  reactive: number,
): SceneVelocityDrawItem {
  return {
    ...(meshBuf.meshId !== undefined ? { meshId: meshBuf.meshId } : {}),
    ...(meshBuf.vertexBuf !== undefined ? { vertexBuf: meshBuf.vertexBuf } : {}),
    vertexCount: meshBuf.vertexCount,
    indexBuf: meshBuf.indexBuf,
    indexCount: meshBuf.indexCount,
    isUint32: meshBuf.isUint32,
    currModel,
    prevModel,
    writeVelocity,
    motionValid,
    reactive,
  };
}

function isCachedVelocityMeshCurrent(
  cached: CachedMeshBuf | undefined,
  rev: number,
  reusableRec: VelocityMeshRecordLike | undefined,
): boolean {
  if (cached === undefined || cached.revision !== rev) return false;
  if (reusableRec !== undefined) return cached.meshId === reusableRec.meshId;
  return cached.meshId === undefined;
}

export class EcsSceneVelocitySync {
  private readonly meshCache = new Map<number, CachedMeshBuf>();
  private readonly materialCache = new Map<number, CachedMaterialFlags>();
  private readonly skinStates = new Map<EntityHandle, EntitySkinVelocityState>();
  private readonly instanceStates = new Map<EntityHandle, EntityInstanceVelocityState>();
  private lastRegistry: AssetRegistryLike | undefined;
  private readonly prevModels = new Map<EntityHandle, Float32Array>();
  private readonly camScratch = new Float32Array(16);
  private paletteScratch = new Float32Array(SKIN_UNIFORM_MAX_JOINTS * 16);
  private readonly skinLodHandles: (AssetHandle | undefined)[] = [];
  private readonly skinLodBufs: (CachedMeshBuf | undefined)[] = [];
  private readonly skinLodReady: boolean[] = [];
  private instanceScratch = new Float32Array(64 * 32);
  private readonly supportsCompute: boolean;
  private readonly lookupTextureId: ((handle: AssetHandle) => TextureId | undefined) | undefined;
  private readonly skinPalette:
    | ((entity: EntityHandle) => PublishedSkinPalette | undefined)
    | undefined;

  constructor(
    private readonly assets: KernelAssetApi,
    private readonly lookupMeshRecord?: (handle: AssetHandle) => VelocityMeshRecordLike | undefined,
    options?: EcsSceneVelocitySyncOptions,
  ) {
    this.lookupTextureId = options?.lookupTextureId;
    this.supportsCompute = options?.supportsCompute !== false;
    this.skinPalette = options?.skinPalette;
  }

  sync(
    world: World,
    feature: SceneVelocityKernelFeatureHandle,
    writeAllStaticVelocity = false,
  ): void {
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) {
      feature.setDraws([]);
      return;
    }
    if (this.lastRegistry !== registry) {
      this.materialCache.clear();
      this.lastRegistry = registry;
    }

    const draws: SceneVelocityDrawItem[] = [];
    const seenEntities = new Set<EntityHandle>();
    const seenMeshes = new Set<number>();
    const seenMaterials = new Set<number>();
    const seenSkins = new Set<EntityHandle>();
    const seenInstances = new Set<EntityHandle>();
    const lodCam = extractVelocityLodCamera(world, this.camScratch);

    const q = world.query({
      read: [MeshFilter, MeshRenderer],
      optional: [GlobalTransform, Transform, Visibility, Skin, Instances],
    });
    if (q.ok) {
      q.value.forEach((row) => {
        this.processVelocityEntity(
          world,
          registry,
          row,
          lodCam,
          writeAllStaticVelocity,
          seenEntities,
          seenMeshes,
          seenMaterials,
          seenSkins,
          seenInstances,
          draws,
        );
      });
    }

    this.pruneRetiredCaches(seenEntities, seenMeshes, seenMaterials, seenSkins, seenInstances);

    feature.setDraws(draws, writeAllStaticVelocity);
  }

  private hasMixedVelocitySubmeshes(
    registry: AssetRegistryLike,
    meshBuf: CachedMeshBuf,
    mats: readonly AssetHandle[] | undefined,
    seenMaterials: Set<number>,
  ): boolean {
    const submeshes = meshBuf.submeshes;
    if (submeshes === undefined || submeshes.length <= 1) return false;
    return submeshes.some((sub) => {
      const subMat = resolveVelocityMaterialHandle(mats, sub.materialSlot, sub.defaultMaterial);
      const sf = this.resolveMaterialFlags(registry, subMat, seenMaterials);
      return sf.transparentOrNoDepthWrite || sf.alphaCutoff > 0;
    });
  }

  private emitMixedSubmeshVelocityDraws(
    world: World,
    registry: AssetRegistryLike,
    meshHandle: AssetHandle,
    meshBuf: CachedMeshBuf,
    mats: readonly AssetHandle[] | undefined,
    skinDraw: ReturnType<EcsSceneVelocitySync['prepareSkinVelocityDraw']>,
    instDraw: ReturnType<EcsSceneVelocitySync['prepareInstanceVelocityDraw']>,
    lodCam: VelocityLodCamera | undefined,
    currModel: Float32Array,
    prevModel: Float32Array,
    moved: boolean,
    writeAllStaticVelocity: boolean,
    renderLayers: number | undefined,
    seenMeshes: Set<number>,
    seenMaterials: Set<number>,
    draws: SceneVelocityDrawItem[],
  ): void {
    const submeshes = meshBuf.submeshes;
    if (submeshes === undefined) return;
    for (let s = 0; s < submeshes.length; s++) {
      const sub = submeshes[s];
      if (sub === undefined || sub.indexCount <= 0) continue;
      const subMat = resolveVelocityMaterialHandle(mats, sub.materialSlot, sub.defaultMaterial);
      const sf = this.resolveMaterialFlags(registry, subMat, seenMaterials);
      if (sf.transparentOrNoDepthWrite) continue;
      // Skinned/instanced velocity shaders do not perform alpha-cutout discard; let forward-opaque seed depth.
      if (sf.alphaCutoff > 0 && (skinDraw !== undefined || instDraw !== undefined)) continue;
      const subMeshBuf: CachedMeshBuf = { ...meshBuf, indexCount: sub.indexCount };
      const startLen = draws.length;
      this.emitEntityVelocityDraw(
        world,
        registry,
        meshHandle,
        subMeshBuf,
        sf,
        skinDraw,
        instDraw,
        lodCam,
        currModel,
        prevModel,
        moved,
        writeAllStaticVelocity,
        renderLayers,
        seenMeshes,
        draws,
      );
      for (let k = startLen; k < draws.length; k++) {
        const d = draws[k];
        if (d !== undefined) {
          draws[k] = { ...d, firstIndex: sub.indexOffset, indexCount: sub.indexCount };
        }
      }
      // Coalesce contiguous opaque submesh draws with identical velocity/cull state into one range
      // (avoids emitting ~100 redundant prepass draws on multi-submesh scenes like Sponza).
      if (
        sf.alphaCutoff <= 0 &&
        draws.length === startLen + 1 &&
        startLen > 0 &&
        canCoalesceOpaqueVelocityDraw(draws[startLen - 1], draws[startLen])
      ) {
        const prev = draws[startLen - 1] as SceneVelocityDrawItem;
        const curr = draws[startLen] as SceneVelocityDrawItem;
        draws[startLen - 1] = { ...prev, indexCount: prev.indexCount + curr.indexCount };
        draws.pop();
      }
    }
  }

  private processVelocityEntity(
    world: World,
    registry: AssetRegistryLike,
    row: {
      readonly entity: EntityHandle;
      get<T>(comp: T): unknown;
    },
    lodCam: VelocityLodCamera | undefined,
    writeAllStaticVelocity: boolean,
    seenEntities: Set<EntityHandle>,
    seenMeshes: Set<number>,
    seenMaterials: Set<number>,
    seenSkins: Set<EntityHandle>,
    seenInstances: Set<EntityHandle>,
    draws: SceneVelocityDrawItem[],
  ): void {
    const entity = row.entity;
    if (world.hasComponent(entity, Lines) || world.hasComponent(entity, Points)) return;
    const vis = row.get(Visibility) as { readonly state: number } | undefined;
    if (vis?.state === 1) return;
    const mf = row.get(MeshFilter) as { readonly assetHandle: AssetHandle };
    const mr = row.get(MeshRenderer) as {
      readonly materials?: readonly AssetHandle[];
      readonly renderLayers?: number | undefined;
    };
    const meshKey = Number(mf.assetHandle);
    if (meshKey <= 0) return;
    const meshBuf = this.ensureMeshBuf(registry, mf.assetHandle);
    if (meshBuf === undefined) return;
    const mats = mr.materials;
    const hasMixedSubmeshes = this.hasMixedVelocitySubmeshes(
      registry,
      meshBuf,
      mats,
      seenMaterials,
    );
    // Transparent / non-depth-writing single-material meshes must not write to the opaque velocity buffer.
    const matFlags = this.resolveMaterialFlags(
      registry,
      resolveVelocityMaterialHandle(mats, 0, meshBuf.defaultMaterial0),
      seenMaterials,
    );
    if (!hasMixedSubmeshes && matFlags.transparentOrNoDepthWrite) return;
    seenMeshes.add(meshKey);
    seenEntities.add(entity);

    const currModel = readVelocityRowModelMatrix(
      row.get(GlobalTransform) as { readonly world?: ArrayLike<number> } | undefined,
      row.get(Transform) as
        | {
            readonly pos: ArrayLike<number>;
            readonly quat: ArrayLike<number>;
            readonly scale: ArrayLike<number>;
          }
        | undefined,
    );
    const { prevModel, moved } = this.updateEntityModelHistory(entity, currModel);
    const instComp = row.get(Instances) as { readonly transforms: Float32Array } | undefined;
    const skinDraw =
      row.get(Skin) !== undefined
        ? this.prepareSkinnedLevelDraw(
            world,
            registry,
            entity,
            mf.assetHandle,
            meshBuf,
            lodCam,
            currModel,
            seenMeshes,
          )
        : undefined;
    if (skinDraw !== undefined) seenSkins.add(entity);
    const instDraw =
      skinDraw === undefined && instComp !== undefined && instComp.transforms.length >= 16
        ? this.prepareInstanceVelocityDraw(entity, instComp.transforms)
        : undefined;
    if (instDraw !== undefined) seenInstances.add(entity);

    if (hasMixedSubmeshes) {
      if (meshBuf.lods === undefined || meshBuf.lods.length === 0) {
        this.emitMixedSubmeshVelocityDraws(
          world,
          registry,
          mf.assetHandle,
          meshBuf,
          mats,
          skinDraw,
          instDraw,
          lodCam,
          currModel,
          prevModel,
          moved,
          writeAllStaticVelocity,
          mr.renderLayers,
          seenMeshes,
          seenMaterials,
          draws,
        );
      }
      return;
    }
    if (matFlags.alphaCutoff > 0 && (skinDraw !== undefined || instDraw !== undefined)) return;
    this.emitEntityVelocityDraw(
      world,
      registry,
      mf.assetHandle,
      meshBuf,
      matFlags,
      skinDraw,
      instDraw,
      lodCam,
      currModel,
      prevModel,
      moved,
      writeAllStaticVelocity,
      mr.renderLayers,
      seenMeshes,
      draws,
    );
  }

  /**
   * The skinned draw of the LOD level this frame's camera selects, switched at the
   * threshold as the main pass does; level 0 without a chain or camera.
   */
  private prepareSkinnedLevelDraw(
    world: World,
    registry: AssetRegistryLike,
    entity: EntityHandle,
    meshHandle: AssetHandle,
    meshBuf: CachedMeshBuf,
    lodCam: VelocityLodCamera | undefined,
    currModel: Float32Array,
    seenMeshes: Set<number>,
  ): ReturnType<EcsSceneVelocitySync['prepareSkinVelocityDraw']> {
    const lods = meshBuf.lods;
    if (lods === undefined || lods.length === 0 || lodCam === undefined)
      return this.prepareSkinVelocityDraw(registry, entity, meshHandle, meshBuf);
    const handles = this.skinLodHandles;
    const bufs = this.skinLodBufs;
    const ready = this.skinLodReady;
    handles.length = 1;
    bufs.length = 1;
    ready.length = 1;
    handles[0] = meshHandle;
    bufs[0] = meshBuf;
    ready[0] = true;
    for (let i = 0; i < lods.length; i++) {
      const lod = lods[i] as MeshLodLevel;
      const handle = resolveVelocityLodHandle(world, registry, lod.mesh);
      const buf = handle === undefined ? undefined : this.ensureMeshBuf(registry, handle);
      handles.push(handle);
      bufs.push(buf);
      ready.push(buf !== undefined);
    }
    const height = computeVelocityLodProjectedHeight(meshBuf.localAabb, currModel, lodCam);
    const level =
      lodDraws({ levels: lods, projectedHeight: height, hysteresis: 0, ready })[0]?.level ?? 0;
    const handle = handles[level] ?? meshHandle;
    const buf = bufs[level] ?? meshBuf;
    seenMeshes.add(Number(handle));
    return this.prepareSkinVelocityDraw(registry, entity, handle, buf);
  }

  private updateEntityModelHistory(
    entity: EntityHandle,
    currModel: Float32Array,
  ): { readonly prevModel: Float32Array; readonly moved: boolean } {
    const prevStored = this.prevModels.get(entity);
    const prevModel = new Float32Array(16);
    let moved = false;
    if (prevStored !== undefined) {
      prevModel.set(prevStored, 0);
      moved = matricesDiffer(currModel, prevStored);
      prevStored.set(currModel, 0);
    } else {
      prevModel.set(currModel, 0);
      this.prevModels.set(entity, new Float32Array(currModel));
    }
    return { prevModel, moved };
  }

  private emitEntityVelocityDraw(
    world: World,
    registry: AssetRegistryLike,
    meshHandle: AssetHandle,
    meshBuf: CachedMeshBuf,
    matFlags: CachedMaterialFlags,
    skinDraw: ReturnType<EcsSceneVelocitySync['prepareSkinVelocityDraw']>,
    instDraw: ReturnType<EcsSceneVelocitySync['prepareInstanceVelocityDraw']>,
    lodCam: VelocityLodCamera | undefined,
    currModel: Float32Array,
    prevModel: Float32Array,
    moved: boolean,
    writeAllStaticVelocity: boolean,
    renderLayers: number | undefined,
    seenMeshes: Set<number>,
    draws: SceneVelocityDrawItem[],
  ): void {
    const untrackedDisp = matFlags.untrackedDisplacement;
    const motionValid = !untrackedDisp;
    const reactive = matFlags.reactive;
    const writeVelocity =
      moved ||
      untrackedDisp ||
      writeAllStaticVelocity ||
      skinDraw?.moved === true ||
      instDraw?.moved === true;
    const layerField = renderLayers === undefined ? {} : { renderLayers };

    if (skinDraw !== undefined) {
      this.pushSkinnedVelocityDraw(
        skinDraw.meshBuf,
        skinDraw,
        writeVelocity,
        motionValid,
        reactive,
        renderLayers,
        draws,
      );
      return;
    }
    const base: SceneVelocityDrawItem = {
      ...buildMeshVelocityDrawBase(
        meshBuf,
        currModel,
        prevModel,
        writeVelocity,
        motionValid,
        reactive,
      ),
      ...layerField,
    };
    if (instDraw !== undefined) {
      draws.push({
        ...base,
        instanceBuf: instDraw.buffer,
        instanceCount: instDraw.instanceCount,
      });
      return;
    }
    if (meshBuf.lods !== undefined && meshBuf.lods.length > 0) {
      this.emitLodVelocityDraws(
        world,
        registry,
        meshBuf,
        meshBuf.lods,
        lodCam,
        currModel,
        prevModel,
        writeVelocity,
        motionValid,
        reactive,
        renderLayers,
        seenMeshes,
        draws,
      );
      return;
    }
    if (matFlags.alphaCutoff > 0) {
      const maskedExtras = this.resolveMaskedDrawExtras(registry, meshHandle, meshBuf, matFlags);
      if (maskedExtras === undefined) return;
      draws.push({ ...base, ...maskedExtras });
      return;
    }
    draws.push(base);
  }

  private pushSkinnedVelocityDraw(
    meshBuf: CachedMeshBuf,
    skinDraw: NonNullable<ReturnType<EcsSceneVelocitySync['prepareSkinVelocityDraw']>>,
    writeVelocity: boolean,
    motionValid: boolean,
    reactive: number,
    renderLayers: number | undefined,
    draws: SceneVelocityDrawItem[],
  ): void {
    draws.push({
      ...(skinDraw.meshId !== undefined ? { meshId: skinDraw.meshId } : {}),
      ...(skinDraw.vertexBuf !== undefined ? { vertexBuf: skinDraw.vertexBuf } : {}),
      vertexCount: meshBuf.vertexCount,
      indexBuf: skinDraw.meshId !== undefined ? undefined : meshBuf.indexBuf,
      indexCount: meshBuf.indexCount,
      isUint32: meshBuf.isUint32,
      currModel: IDENTITY_MAT4,
      prevModel: IDENTITY_MAT4,
      writeVelocity,
      motionValid,
      reactive,
      currJointsBuf: skinDraw.currJointsBuf,
      prevJointsBuf: skinDraw.prevJointsBuf,
      jointCount: skinDraw.jointCount,
      ...(renderLayers === undefined ? {} : { renderLayers }),
    });
  }

  private ensureEntitySkinState(
    entity: EntityHandle,
    jointCount: number,
  ): EntitySkinVelocityState | undefined {
    const existing = this.skinStates.get(entity);
    const minJoints = this.supportsCompute ? jointCount : SKIN_UNIFORM_MAX_JOINTS;
    if (existing !== undefined && existing.capacityJoints >= minJoints) {
      return existing;
    }
    if (existing !== undefined) {
      this.assets.destroyBuffer(existing.bufs[0]);
      this.assets.destroyBuffer(existing.bufs[1]);
    }
    const cap = this.supportsCompute ? Math.max(jointCount, 32) : SKIN_UNIFORM_MAX_JOINTS;
    const usage = this.supportsCompute
      ? GPU_BUF_STORAGE | GPU_BUF_COPY_DST
      : GPU_BUF_UNIFORM | GPU_BUF_COPY_DST;
    const byteSize = cap * 64;
    const b0 = this.assets.createBuffer({
      size: byteSize,
      usage,
      label: `scene-velocity.skin.${Number(entity)}.a`,
    });
    if (!b0.ok) return undefined;
    const b1 = this.assets.createBuffer({
      size: byteSize,
      usage,
      label: `scene-velocity.skin.${Number(entity)}.b`,
    });
    if (!b1.ok) {
      this.assets.destroyBuffer(b0.value);
      return undefined;
    }
    const created: EntitySkinVelocityState = {
      bufs: [b0.value, b1.value],
      capacityJoints: cap,
      parity: 0,
      hasPrev: false,
      revision: 0,
      settled: false,
    };
    this.skinStates.set(entity, created);
    return created;
  }

  private resolveSkinnedMeshSource(
    registry: AssetRegistryLike,
    meshHandle: AssetHandle,
    meshBuf: CachedMeshBuf,
  ):
    | { readonly meshId?: MeshId | undefined; readonly vertexBuf?: BufferId | undefined }
    | undefined {
    const liveRec = this.lookupMeshRecord?.(meshHandle);
    if (liveRec?.skinned && liveRec.hasExternalVb !== true) {
      meshBuf.skinnedMeshId = liveRec.meshId;
      return { meshId: liveRec.meshId };
    }
    if (meshBuf.skinnedVertexBuf !== undefined) {
      return { vertexBuf: meshBuf.skinnedVertexBuf };
    }
    const mesh = readAsset<MeshAsset>(registry, meshHandle);
    if (mesh === undefined) return undefined;
    const packed = readSkinnedVertex80(mesh);
    if (packed === undefined) return undefined;
    const vbRes = this.assets.createBuffer({
      size: Math.max(80, packed.byteLength),
      usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
      label: `scene-velocity.skin-vb.${Number(meshHandle)}`,
    });
    if (!vbRes.ok) return undefined;
    this.assets.writeBuffer(
      vbRes.value,
      0,
      new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength),
    );
    meshBuf.skinnedVertexBuf = vbRes.value;
    return { vertexBuf: vbRes.value };
  }

  /**
   * Current and previous joint buffers for a skinned velocity draw. Buffers are written
   * only when the published palette changed, plus one write that makes both equal.
   */
  private prepareSkinVelocityDraw(
    registry: AssetRegistryLike,
    entity: EntityHandle,
    meshHandle: AssetHandle,
    meshBuf: CachedMeshBuf,
  ):
    | {
        readonly meshId?: MeshId | undefined;
        readonly vertexBuf?: BufferId | undefined;
        readonly currJointsBuf: BufferId;
        readonly prevJointsBuf: BufferId;
        readonly jointCount: number;
        readonly moved: boolean;
        /** Geometry of the LOD level this draw uses. */
        readonly meshBuf: CachedMeshBuf;
      }
    | undefined {
    const published = this.skinPalette?.(entity);
    if (published === undefined) return undefined;
    const jointCount = this.supportsCompute
      ? published.jointCount
      : Math.min(published.jointCount, SKIN_UNIFORM_MAX_JOINTS);
    if (jointCount <= 0) return undefined;

    const meshSource = this.resolveSkinnedMeshSource(registry, meshHandle, meshBuf);
    if (meshSource === undefined) return undefined;
    const skinState = this.ensureEntitySkinState(entity, jointCount);
    if (skinState === undefined) return undefined;

    let moved = false;
    if (!skinState.hasPrev) {
      this.writeSkinPalette(skinState, published.matrices, jointCount);
      this.writeSkinPalette(skinState, published.matrices, jointCount);
      skinState.hasPrev = true;
      skinState.settled = true;
    } else if (skinState.revision !== published.revision) {
      this.writeSkinPalette(skinState, published.matrices, jointCount);
      skinState.settled = false;
      moved = true;
    } else if (!skinState.settled) {
      this.writeSkinPalette(skinState, published.matrices, jointCount);
      skinState.settled = true;
    }
    skinState.revision = published.revision;
    const currIdx = skinState.parity === 0 ? 1 : 0;
    return {
      ...meshSource,
      currJointsBuf: skinState.bufs[currIdx],
      prevJointsBuf: skinState.bufs[skinState.parity],
      jointCount,
      moved,
      meshBuf,
    };
  }

  /** Write a palette into the next buffer, padded to the uniform layout, and flip parity. */
  private writeSkinPalette(
    skinState: EntitySkinVelocityState,
    matrices: Float32Array,
    jointCount: number,
  ): void {
    const uploadJoints = this.supportsCompute ? jointCount : SKIN_UNIFORM_MAX_JOINTS;
    const floats = uploadJoints * 16;
    if (this.paletteScratch.length < floats) this.paletteScratch = new Float32Array(floats);
    const scratch = this.paletteScratch;
    for (let i = 0, n = jointCount * 16; i < n; i++) scratch[i] = matrices[i] as number;
    for (let j = jointCount; j < uploadJoints; j++) this.paletteScratch.set(IDENTITY_MAT4, j * 16);
    const bytes = new Uint8Array(
      this.paletteScratch.buffer,
      this.paletteScratch.byteOffset,
      floats * 4,
    );
    this.assets.writeBuffer(skinState.bufs[skinState.parity], 0, bytes);
    skinState.parity = skinState.parity === 0 ? 1 : 0;
  }

  private prepareInstanceVelocityDraw(
    entity: EntityHandle,
    transforms: Float32Array,
  ):
    | { readonly buffer: BufferId; readonly instanceCount: number; readonly moved: boolean }
    | undefined {
    const instanceCount = Math.floor(transforms.length / 16);
    if (instanceCount <= 0) return undefined;
    let state = this.instanceStates.get(entity);
    if (state === undefined || state.capacityInstances < instanceCount) {
      if (state !== undefined) this.assets.destroyBuffer(state.buffer);
      const cap = Math.max(instanceCount, 16);
      const bufRes = this.assets.createBuffer({
        size: cap * 128,
        usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
        label: `scene-velocity.instances.${Number(entity)}`,
      });
      if (!bufRes.ok) return undefined;
      state = {
        buffer: bufRes.value,
        capacityInstances: cap,
        prevTransforms: new Float32Array(cap * 16),
        prevCount: 0,
      };
      this.instanceStates.set(entity, state);
    }
    const floatsNeeded = instanceCount * 32;
    if (this.instanceScratch.length < floatsNeeded) {
      this.instanceScratch = new Float32Array(floatsNeeded);
    }
    const hasMatchingPrev = state.prevCount === instanceCount;
    let moved = false;
    for (let i = 0; i < instanceCount; i++) {
      const srcOff = i * 16;
      const dstOff = i * 32;
      const currSlice = transforms.subarray(srcOff, srcOff + 16);
      this.instanceScratch.set(currSlice, dstOff);
      if (hasMatchingPrev) {
        const prevSlice = state.prevTransforms.subarray(srcOff, srcOff + 16);
        this.instanceScratch.set(prevSlice, dstOff + 16);
        if (!moved && matricesDiffer(currSlice, prevSlice)) moved = true;
      } else {
        this.instanceScratch.set(currSlice, dstOff + 16);
      }
    }
    this.assets.writeBuffer(
      state.buffer,
      0,
      new Uint8Array(
        this.instanceScratch.buffer,
        this.instanceScratch.byteOffset,
        floatsNeeded * 4,
      ),
    );
    state.prevTransforms.set(transforms.subarray(0, instanceCount * 16), 0);
    state.prevCount = instanceCount;
    return { buffer: state.buffer, instanceCount, moved };
  }

  private resolveMaskedDrawExtras(
    registry: AssetRegistryLike,
    meshHandle: AssetHandle,
    meshBuf: CachedMeshBuf,
    matFlags: CachedMaterialFlags,
  ):
    | {
        readonly alphaCutoff: number;
        readonly alphaTextureId?: TextureId | undefined;
        readonly alphaMaskTextureId?: TextureId | undefined;
        readonly alphaTextureChannel?: number | undefined;
        readonly baseColorAlpha: number;
        readonly uvTransform?:
          | readonly [number, number, number, number, number, number]
          | undefined;
        readonly flipY?: boolean | undefined;
        readonly cullMode: 'back' | 'front' | 'none';
        readonly maskedVertexBuf: BufferId;
      }
    | undefined {
    let texId: TextureId | undefined;
    if (matFlags.baseColorTexHandle !== undefined) {
      texId = this.lookupTextureId?.(matFlags.baseColorTexHandle);
      if (texId === undefined) return undefined;
    }
    let alphaMaskTexId: TextureId | undefined;
    if (matFlags.alphaMaskTexHandle !== undefined) {
      alphaMaskTexId = this.lookupTextureId?.(matFlags.alphaMaskTexHandle);
      if (alphaMaskTexId === undefined) return undefined;
    }
    if (meshBuf.maskedVertexBuf === undefined) {
      const mesh = readAsset<MeshAsset>(registry, meshHandle);
      if (mesh === undefined) return undefined;
      const positions = readPositions(mesh);
      const count = Math.floor(positions.length / 3);
      if (count <= 0) return undefined;
      const uvs = readUvs(mesh, count);
      const packed = new Float32Array(count * 5);
      for (let i = 0; i < count; i++) {
        packed[i * 5] = positions[i * 3] ?? 0;
        packed[i * 5 + 1] = positions[i * 3 + 1] ?? 0;
        packed[i * 5 + 2] = positions[i * 3 + 2] ?? 0;
        packed[i * 5 + 3] = uvs[i * 2] ?? 0;
        packed[i * 5 + 4] = uvs[i * 2 + 1] ?? 0;
      }
      const vbRes = this.assets.createBuffer({
        size: Math.max(20, packed.byteLength),
        usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
        label: `scene-velocity.masked-vb.${Number(meshHandle)}`,
      });
      if (!vbRes.ok) return undefined;
      this.assets.writeBuffer(
        vbRes.value,
        0,
        new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength),
      );
      meshBuf.maskedVertexBuf = vbRes.value;
    }
    return {
      alphaCutoff: matFlags.alphaCutoff,
      ...(texId === undefined ? {} : { alphaTextureId: texId }),
      ...(alphaMaskTexId === undefined
        ? {}
        : {
            alphaMaskTextureId: alphaMaskTexId,
            alphaTextureChannel: matFlags.alphaTextureChannel,
          }),
      baseColorAlpha: matFlags.baseColorAlpha,
      ...(matFlags.uvTransform === undefined ? {} : { uvTransform: matFlags.uvTransform }),
      ...(matFlags.flipY ? { flipY: true } : {}),
      cullMode: matFlags.cullMode,
      maskedVertexBuf: meshBuf.maskedVertexBuf,
    };
  }

  private emitLodVelocityDraws(
    world: World,
    registry: AssetRegistryLike,
    meshBuf: CachedMeshBuf,
    lods: readonly MeshLodLevel[],
    lodCam: VelocityLodCamera | undefined,
    currModel: Float32Array,
    prevModel: Float32Array,
    writeVelocity: boolean,
    motionValid: boolean,
    reactive: number,
    renderLayers: number | undefined,
    seenMeshes: Set<number>,
    draws: SceneVelocityDrawItem[],
  ): void {
    const levelBufs: (CachedMeshBuf | undefined)[] = [meshBuf];
    const ready: boolean[] = [true];
    for (let li = 0; li < lods.length; li++) {
      const lodEntry = lods[li];
      const lodHandle =
        lodEntry === undefined
          ? undefined
          : resolveVelocityLodHandle(world, registry, lodEntry.mesh);
      if (lodHandle !== undefined) {
        const lb = this.ensureMeshBuf(registry, lodHandle);
        if (lb !== undefined) {
          seenMeshes.add(Number(lodHandle));
          levelBufs.push(lb);
          ready.push(true);
          continue;
        }
      }
      levelBufs.push(undefined);
      ready.push(false);
    }
    const selectedLevels = new Set<number>();
    if (lodCam !== undefined) {
      const projH = computeVelocityLodProjectedHeight(meshBuf.localAabb, currModel, lodCam);
      const active = lodDraws({
        levels: lods,
        projectedHeight: projH,
        hysteresis: meshBuf.lodHysteresis,
        ready,
      });
      for (let ai = 0; ai < active.length; ai++) {
        const entry = active[ai];
        if (entry !== undefined) selectedLevels.add(entry.level);
      }
    } else {
      selectedLevels.add(0);
    }
    for (let li = 0; li < levelBufs.length; li++) {
      const lb = levelBufs[li];
      if (lb === undefined) continue;
      draws.push({
        ...(lb.meshId !== undefined ? { meshId: lb.meshId } : {}),
        ...(lb.vertexBuf !== undefined ? { vertexBuf: lb.vertexBuf } : {}),
        vertexCount: lb.vertexCount,
        indexBuf: lb.indexBuf,
        indexCount: lb.indexCount,
        isUint32: lb.isUint32,
        currModel,
        prevModel,
        writeVelocity,
        motionValid,
        reactive,
        instanceCount: selectedLevels.has(li) ? 1 : 0,
        useIndirect: true,
        ...(renderLayers === undefined ? {} : { renderLayers }),
      });
    }
  }

  private destroyCachedMeshBuffers(entry: CachedMeshBuf | undefined): void {
    if (entry === undefined) return;
    if (entry.vertexBuf !== undefined) this.assets.destroyBuffer(entry.vertexBuf);
    if (entry.indexBuf !== undefined) this.assets.destroyBuffer(entry.indexBuf);
    if (entry.maskedVertexBuf !== undefined) this.assets.destroyBuffer(entry.maskedVertexBuf);
    if (entry.skinnedVertexBuf !== undefined) this.assets.destroyBuffer(entry.skinnedVertexBuf);
  }

  private pruneRetiredCaches(
    seenEntities: ReadonlySet<EntityHandle>,
    seenMeshes: ReadonlySet<number>,
    seenMaterials: ReadonlySet<number>,
    seenSkins: ReadonlySet<EntityHandle>,
    seenInstances: ReadonlySet<EntityHandle>,
  ): void {
    for (const entity of this.prevModels.keys()) {
      if (!seenEntities.has(entity)) this.prevModels.delete(entity);
    }
    for (const [entity, st] of this.skinStates) {
      if (!seenSkins.has(entity)) {
        this.assets.destroyBuffer(st.bufs[0]);
        this.assets.destroyBuffer(st.bufs[1]);
        this.skinStates.delete(entity);
      }
    }
    for (const [entity, st] of this.instanceStates) {
      if (!seenInstances.has(entity)) {
        this.assets.destroyBuffer(st.buffer);
        this.instanceStates.delete(entity);
      }
    }
    for (const [key, entry] of this.meshCache) {
      if (!seenMeshes.has(key)) {
        this.destroyCachedMeshBuffers(entry);
        this.meshCache.delete(key);
      }
    }
    for (const key of this.materialCache.keys()) {
      if (!seenMaterials.has(key)) this.materialCache.delete(key);
    }
  }

  private resolveMaterialFlags(
    registry: AssetRegistryLike,
    matHandle: AssetHandle | undefined,
    seenMaterials: Set<number>,
  ): CachedMaterialFlags {
    if (matHandle === undefined || Number(matHandle) <= 0) return DEFAULT_MATERIAL_FLAGS;
    const key = Number(matHandle);
    seenMaterials.add(key);
    const revRes = registry.revision(matHandle);
    if (revRes.ok) {
      const cached = this.materialCache.get(key);
      if (cached !== undefined && cached.revision === revRes.value) return cached;
    }
    const mat = readAsset<MaterialAsset>(registry, matHandle);
    const vals = (mat?.values as Readonly<Record<string, unknown>> | undefined) ?? {};
    const alphaMask = readMaterialAlphaMaskTexture(vals);
    const entry: CachedMaterialFlags = {
      revision: revRes.ok ? revRes.value : -1,
      transparentOrNoDepthWrite: isMaterialTransparentOrNoDepthWrite(mat),
      untrackedDisplacement: hasMaterialUntrackedDisplacement(mat),
      reactive: computeMaterialVelocityReactivity(mat),
      alphaCutoff: readMaterialAlphaCutoff(mat),
      baseColorAlpha: readMaterialBaseColorAlpha(vals),
      baseColorTexHandle: readTextureAssetHandle(vals.baseColorTexture ?? vals.albedoTexture),
      alphaMaskTexHandle: alphaMask.alphaMaskTexHandle,
      alphaTextureChannel: alphaMask.alphaTextureChannel,
      uvTransform: readMaterialUvTransform(vals),
      flipY: readNumericScalar(vals.flipY, 0) !== 0,
      cullMode: readMaterialCullMode(mat),
    };
    if (revRes.ok) this.materialCache.set(key, entry);
    return entry;
  }

  resetHistory(): void {
    this.prevModels.clear();
    for (const st of this.skinStates.values()) {
      st.hasPrev = false;
    }
    for (const st of this.instanceStates.values()) {
      st.prevCount = 0;
    }
  }

  private buildReusableVelocityMeshBuf(
    key: number,
    rev: number,
    reusableRec: VelocityMeshRecordLike,
    mesh: MeshAsset,
    cached: CachedMeshBuf | undefined,
  ): CachedMeshBuf {
    this.destroyCachedMeshBuffers(cached);
    const aabb = new Float32Array(6);
    aabb[0] = reusableRec.boundsMin[0];
    aabb[1] = reusableRec.boundsMin[1];
    aabb[2] = reusableRec.boundsMin[2];
    aabb[3] = reusableRec.boundsMax[0];
    aabb[4] = reusableRec.boundsMax[1];
    aabb[5] = reusableRec.boundsMax[2];
    const entry: CachedMeshBuf = {
      revision: rev,
      meshId: reusableRec.meshId,
      vertexBuf: undefined,
      vertexCount: reusableRec.vertexCount,
      indexBuf: undefined,
      indexCount: reusableRec.indexCount,
      isUint32: reusableRec.isUint32Index,
      localAabb: aabb,
      lods: mesh.lods,
      lodHysteresis: mesh.lodHysteresis ?? 0,
      ...extractVelocityMeshSubmeshMeta(mesh),
    };
    this.meshCache.set(key, entry);
    return entry;
  }

  private uploadVelocityIndexBuffer(
    key: number,
    indices: Uint16Array | Uint32Array,
  ):
    | { readonly indexBuf: BufferId; readonly indexCount: number; readonly isUint32: boolean }
    | undefined {
    const isUint32 = indices instanceof Uint32Array;
    const ibRaw = new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength);
    const paddedSize = Math.max(4, (ibRaw.byteLength + 3) & ~3);
    const ibRes = this.assets.createBuffer({
      size: paddedSize,
      usage: GPU_BUF_INDEX | GPU_BUF_COPY_DST,
      label: `scene-velocity.ib.${key}`,
    });
    if (!ibRes.ok) return undefined;
    if (paddedSize === ibRaw.byteLength) {
      this.assets.writeBuffer(ibRes.value, 0, ibRaw);
    } else {
      const padded = new Uint8Array(paddedSize);
      padded.set(ibRaw);
      this.assets.writeBuffer(ibRes.value, 0, padded);
    }
    return {
      indexBuf: ibRes.value,
      indexCount: indices.length,
      isUint32,
    };
  }

  private ensureMeshBuf(
    registry: AssetRegistryLike,
    handle: AssetHandle,
  ): CachedMeshBuf | undefined {
    const key = Number(handle);
    const revRes = registry.revision(handle);
    const rev = revRes.ok ? revRes.value : 0;
    const cached = this.meshCache.get(key);
    const liveRec = this.lookupMeshRecord?.(handle);
    const reusableRec =
      liveRec !== undefined &&
      liveRec.hasSplitStreams === true &&
      !liveRec.skinned &&
      liveRec.hasExternalVb !== true
        ? liveRec
        : undefined;
    if (isCachedVelocityMeshCurrent(cached, rev, reusableRec)) {
      return cached;
    }
    const mesh = readAsset<MeshAsset>(registry, handle);
    if (mesh === undefined) return undefined;
    if (reusableRec !== undefined && reusableRec.vertexCount > 0) {
      return this.buildReusableVelocityMeshBuf(key, rev, reusableRec, mesh, cached);
    }
    const positions = readPositions(mesh);
    if (positions.length < 3) return undefined;
    const vbRes = this.assets.createBuffer({
      size: Math.max(16, positions.byteLength),
      usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
      label: `scene-velocity.vb.${key}`,
    });
    if (!vbRes.ok) return undefined;
    this.assets.writeBuffer(
      vbRes.value,
      0,
      new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength),
    );
    let indexBuf: BufferId | undefined;
    let indexCount = 0;
    let isUint32 = false;
    if (mesh.indices !== undefined && mesh.indices.length > 0) {
      const uploaded = this.uploadVelocityIndexBuffer(key, mesh.indices);
      if (uploaded === undefined) {
        this.assets.destroyBuffer(vbRes.value);
        return undefined;
      }
      indexBuf = uploaded.indexBuf;
      indexCount = uploaded.indexCount;
      isUint32 = uploaded.isUint32;
    }
    this.destroyCachedMeshBuffers(cached);
    const entry: CachedMeshBuf = {
      revision: rev,
      meshId: undefined,
      vertexBuf: vbRes.value,
      vertexCount: Math.floor(positions.length / 3),
      indexBuf,
      indexCount,
      isUint32,
      localAabb: computePositionsAabb(positions, mesh.aabb),
      lods: mesh.lods,
      lodHysteresis: mesh.lodHysteresis ?? 0,
      ...extractVelocityMeshSubmeshMeta(mesh),
    };
    this.meshCache.set(key, entry);
    return entry;
  }

  dispose(): void {
    for (const entry of this.meshCache.values()) {
      this.destroyCachedMeshBuffers(entry);
    }
    for (const st of this.skinStates.values()) {
      this.assets.destroyBuffer(st.bufs[0]);
      this.assets.destroyBuffer(st.bufs[1]);
    }
    for (const st of this.instanceStates.values()) {
      this.assets.destroyBuffer(st.buffer);
    }
    this.meshCache.clear();
    this.materialCache.clear();
    this.skinStates.clear();
    this.instanceStates.clear();
    this.lastRegistry = undefined;
    this.prevModels.clear();
  }
}
