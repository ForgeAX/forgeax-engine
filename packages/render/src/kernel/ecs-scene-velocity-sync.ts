// Synchronizes ECS opaque meshes into `SceneVelocityKernelFeature` with per-entity previous
// world matrices and displacement-invalidity detection (`SCENE_VELOCITY_INVALID_MOTION`).

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { copyMeshAttribute } from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import type {
  BufferId,
  KernelAssetApi,
  SceneVelocityDrawItem,
  SceneVelocityKernelFeatureHandle,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset, MeshAsset, MeshLodLevel } from '@forgeax/engine-types';
import { CAMERA_PROJECTION_ORTHOGRAPHIC, Camera } from '../components/camera';
import { Lines } from '../components/lines';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { Points } from '../components/points';
import { Visibility } from '../components/visibility';
import { lodDraws, sphereProjectedHeight } from '../scene/visibility/lod-selector';
import { writePoseMatrixAt } from './ecs-extract';

const GPU_BUF_VERTEX = 0x20;
const GPU_BUF_INDEX = 0x10;
const GPU_BUF_COPY_DST = 0x08;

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

interface CachedMeshBuf {
  readonly revision: number;
  readonly vertexBuf: BufferId;
  readonly vertexCount: number;
  readonly indexBuf: BufferId | undefined;
  readonly indexCount: number;
  readonly isUint32: boolean;
  readonly localAabb: Float32Array;
  readonly lods: readonly MeshLodLevel[] | undefined;
  readonly lodHysteresis: number;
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

function matricesDiffer(a: Float32Array, b: Float32Array): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 1e-6) return true;
  }
  return false;
}

interface CachedMaterialFlags {
  readonly revision: number;
  readonly transparentOrNoDepthWrite: boolean;
  readonly untrackedDisplacement: boolean;
}

const DEFAULT_MATERIAL_FLAGS: CachedMaterialFlags = Object.freeze({
  revision: -1,
  transparentOrNoDepthWrite: false,
  untrackedDisplacement: false,
});

function isMaterialTransparentOrNoDepthWrite(mat: MaterialAsset | undefined): boolean {
  if (mat === undefined) return false;
  if ('queue' in mat && typeof mat.queue === 'number' && mat.queue >= 3000) return true;
  if ('alphaMode' in mat && (mat.alphaMode === 'blend' || mat.alphaMode === 'premultiplied')) {
    return true;
  }
  const rs = mat.passes?.[0]?.renderState;
  return rs !== undefined && (rs.depthWriteEnabled === false || rs.blend !== undefined);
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

export class EcsSceneVelocitySync {
  private readonly meshCache = new Map<number, CachedMeshBuf>();
  private readonly materialCache = new Map<number, CachedMaterialFlags>();
  private lastRegistry: AssetRegistryLike | undefined;
  private readonly prevModels = new Map<EntityHandle, Float32Array>();
  private readonly camScratch = new Float32Array(16);

  constructor(private readonly assets: KernelAssetApi) {}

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
    const lodCam = extractVelocityLodCamera(world, this.camScratch);

    const q = world.query({
      read: [MeshFilter, MeshRenderer],
      optional: [GlobalTransform, Transform, Visibility],
    });
    if (q.ok) {
      q.value.forEach((row) => {
        const entity = row.entity;
        if (world.hasComponent(entity, Lines) || world.hasComponent(entity, Points)) return;
        const vis = row.get(Visibility);
        if (vis !== undefined && vis.state === 1) return;
        const mf = row.get(MeshFilter);
        const mr = row.get(MeshRenderer);
        const meshKey = Number(mf.assetHandle);
        if (meshKey <= 0) return;
        // Transparent / non-depth-writing meshes must not write to the opaque velocity buffer.
        const matFlags = this.resolveMaterialFlags(registry, mr.materials?.[0], seenMaterials);
        if (matFlags.transparentOrNoDepthWrite) return;
        const meshBuf = this.ensureMeshBuf(registry, mf.assetHandle);
        if (meshBuf === undefined) return;
        seenMeshes.add(meshKey);
        seenEntities.add(entity);

        const currModel = new Float32Array(16);
        const gt = row.get(GlobalTransform) as { readonly world?: ArrayLike<number> } | undefined;
        const tr = row.get(Transform);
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

        const prevStored = this.prevModels.get(entity);
        const prevModel = new Float32Array(16);
        let moved = false;
        if (prevStored !== undefined) {
          prevModel.set(prevStored, 0);
          moved = matricesDiffer(currModel, prevStored);
        } else {
          prevModel.set(currModel, 0);
        }

        const untrackedDisp = matFlags.untrackedDisplacement;
        const motionValid = !untrackedDisp;
        const writeVelocity = moved || untrackedDisp || writeAllStaticVelocity;

        if (meshBuf.lods !== undefined && meshBuf.lods.length > 0) {
          const levelBufs: (CachedMeshBuf | undefined)[] = [meshBuf];
          const ready: boolean[] = [true];
          for (let li = 0; li < meshBuf.lods.length; li++) {
            const lodEntry = meshBuf.lods[li];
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
              levels: meshBuf.lods,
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
              vertexBuf: lb.vertexBuf,
              vertexCount: lb.vertexCount,
              indexBuf: lb.indexBuf,
              indexCount: lb.indexCount,
              isUint32: lb.isUint32,
              currModel,
              prevModel,
              writeVelocity,
              motionValid,
              reactive: 0,
              instanceCount: selectedLevels.has(li) ? 1 : 0,
              useIndirect: true,
            });
          }
        } else {
          draws.push({
            vertexBuf: meshBuf.vertexBuf,
            vertexCount: meshBuf.vertexCount,
            indexBuf: meshBuf.indexBuf,
            indexCount: meshBuf.indexCount,
            isUint32: meshBuf.isUint32,
            currModel,
            prevModel,
            writeVelocity,
            motionValid,
            reactive: 0,
          });
        }

        if (prevStored !== undefined) {
          prevStored.set(currModel, 0);
        } else {
          this.prevModels.set(entity, new Float32Array(currModel));
        }
      });
    }

    this.pruneRetiredCaches(seenEntities, seenMeshes, seenMaterials);

    feature.setDraws(draws, writeAllStaticVelocity);
  }

  private pruneRetiredCaches(
    seenEntities: ReadonlySet<EntityHandle>,
    seenMeshes: ReadonlySet<number>,
    seenMaterials: ReadonlySet<number>,
  ): void {
    for (const entity of this.prevModels.keys()) {
      if (!seenEntities.has(entity)) this.prevModels.delete(entity);
    }
    for (const [key, entry] of this.meshCache) {
      if (!seenMeshes.has(key)) {
        this.assets.destroyBuffer(entry.vertexBuf);
        if (entry.indexBuf !== undefined) this.assets.destroyBuffer(entry.indexBuf);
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
    const entry: CachedMaterialFlags = {
      revision: revRes.ok ? revRes.value : -1,
      transparentOrNoDepthWrite: isMaterialTransparentOrNoDepthWrite(mat),
      untrackedDisplacement: hasMaterialUntrackedDisplacement(mat),
    };
    if (revRes.ok) this.materialCache.set(key, entry);
    return entry;
  }

  resetHistory(): void {
    this.prevModels.clear();
  }

  private ensureMeshBuf(
    registry: AssetRegistryLike,
    handle: AssetHandle,
  ): CachedMeshBuf | undefined {
    const key = Number(handle);
    const revRes = registry.revision(handle);
    const rev = revRes.ok ? revRes.value : 0;
    const cached = this.meshCache.get(key);
    if (cached !== undefined && cached.revision === rev) return cached;
    const mesh = readAsset<MeshAsset>(registry, handle);
    if (mesh === undefined) return undefined;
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
      isUint32 = mesh.indices instanceof Uint32Array;
      const ibRaw = new Uint8Array(
        mesh.indices.buffer,
        mesh.indices.byteOffset,
        mesh.indices.byteLength,
      );
      const paddedSize = Math.max(4, (ibRaw.byteLength + 3) & ~3);
      const ibRes = this.assets.createBuffer({
        size: paddedSize,
        usage: GPU_BUF_INDEX | GPU_BUF_COPY_DST,
        label: `scene-velocity.ib.${key}`,
      });
      if (!ibRes.ok) {
        this.assets.destroyBuffer(vbRes.value);
        return undefined;
      }
      if (paddedSize === ibRaw.byteLength) {
        this.assets.writeBuffer(ibRes.value, 0, ibRaw);
      } else {
        const padded = new Uint8Array(paddedSize);
        padded.set(ibRaw);
        this.assets.writeBuffer(ibRes.value, 0, padded);
      }
      indexBuf = ibRes.value;
      indexCount = mesh.indices.length;
    }
    if (cached !== undefined) {
      this.assets.destroyBuffer(cached.vertexBuf);
      if (cached.indexBuf !== undefined) this.assets.destroyBuffer(cached.indexBuf);
    }
    const entry: CachedMeshBuf = {
      revision: rev,
      vertexBuf: vbRes.value,
      vertexCount: Math.floor(positions.length / 3),
      indexBuf,
      indexCount,
      isUint32,
      localAabb: computePositionsAabb(positions, mesh.aabb),
      lods: mesh.lods,
      lodHysteresis: mesh.lodHysteresis ?? 0,
    };
    this.meshCache.set(key, entry);
    return entry;
  }

  dispose(): void {
    for (const entry of this.meshCache.values()) {
      this.assets.destroyBuffer(entry.vertexBuf);
      if (entry.indexBuf !== undefined) this.assets.destroyBuffer(entry.indexBuf);
    }
    this.meshCache.clear();
    this.materialCache.clear();
    this.lastRegistry = undefined;
    this.prevModels.clear();
  }
}
