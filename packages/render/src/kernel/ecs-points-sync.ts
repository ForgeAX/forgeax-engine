// Synchronizes ECS `Points` point-cloud entities (`MeshFilter` + `MeshRenderer` + `Points`)
// into camera-facing quad meshes and custom unlit 4-BGL shaders on `KernelSceneSource`.
// Supports `square`, `circle`, and `soft` shapes, `world` (distance-attenuated) and `pixels`
// size units, per-point RGBA `color`, per-point `uv1.x` size scale, sprite textures,
// additive/alpha blending, depth-write control, and live `assets.writeRange` updates.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { meshAttributeWindow } from '@forgeax/engine-geometry';
import {
  buildKernel4BglCustomSurfaceWgsl,
  type KernelDepthStencilDesc,
  type KernelSceneSource,
  type KernelStandardCustomShaderOptions,
  type KernelStandardRenderObjectInput,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { CAMERA_PROJECTION_ORTHOGRAPHIC, Camera } from '../components/camera';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import {
  type PointShape,
  PointShapeValue,
  PointSizeUnitsValue,
  Points,
  pointShapeFromU32,
  pointSizeUnitsFromU32,
} from '../components/points';
import type { VisibilitySnapshot } from '../extract/visibility';
import type { EcsAssetSync } from './ecs-asset-sync';

// Derived entity IDs sit above GlyphText (0x2000_0000) and Tilemap (0x2800_0000).
const POINTS_ENTITY_BASE = 0x3000_0000;
const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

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
}

interface CameraBasis {
  readonly pos: readonly [number, number, number];
  readonly right: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  readonly forward: readonly [number, number, number];
  readonly isOrtho: boolean;
  readonly focalPerWorld: number;
  readonly worldPerPixel: number;
  readonly sig: string;
}

interface TrackedPointsEntry {
  readonly derivedId: number;
  readonly meshKey: string;
  readonly materialKey: string;
  geometrySig: string;
  materialSig: string;
}

type PointsBlendKind = 'opaque' | 'alpha' | 'additive';

interface ResolvedPointsMaterial {
  readonly baseColor: readonly [number, number, number, number];
  readonly albedoTextureHandle: AssetHandle | undefined;
  readonly blendKind: PointsBlendKind;
  readonly blendState: GPUBlendState | undefined;
  readonly depthWrite: boolean;
  readonly alphaCutoff: number;
  readonly fog: boolean;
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

function readAssetSnapshot<T>(registry: AssetRegistryLike, handle: AssetHandle): T | undefined {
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

function normalize3(
  x: number,
  y: number,
  z: number,
  fx: number,
  fy: number,
  fz: number,
): [number, number, number] {
  const len = Math.hypot(x, y, z);
  return len > 1e-6 ? [x / len, y / len, z / len] : [fx, fy, fz];
}

function writeTrsMatrix(
  pos: ArrayLike<number>,
  quat: ArrayLike<number>,
  scale: ArrayLike<number>,
  out: Float32Array,
): void {
  const px = Number(pos[0] ?? 0);
  const py = Number(pos[1] ?? 0);
  const pz = Number(pos[2] ?? 0);
  const qx = Number(quat[0] ?? 0);
  const qy = Number(quat[1] ?? 0);
  const qz = Number(quat[2] ?? 0);
  const qw = Number(quat[3] ?? 1);
  const sx = Number(scale[0] ?? 1);
  const sy = Number(scale[1] ?? 1);
  const sz = Number(scale[2] ?? 1);
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;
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
  out[12] = px;
  out[13] = py;
  out[14] = pz;
  out[15] = 1;
}

function writeEntityWorldMatrix(
  gt: { readonly world: ArrayLike<number> } | undefined,
  t: {
    readonly pos: ArrayLike<number>;
    readonly quat: ArrayLike<number>;
    readonly scale: ArrayLike<number>;
  },
  out: Float32Array,
): void {
  if (gt !== undefined && gt.world.length >= 16) {
    for (let i = 0; i < 16; i++) out[i] = Number(gt.world[i] ?? 0);
    return;
  }
  writeTrsMatrix(t.pos, t.quat, t.scale, out);
}

function readCameraBasis(world: World, viewportHeight: number): CameraBasis {
  const safeH = Math.max(1, viewportHeight);
  const q = world.query({ read: [Camera, Transform], optional: [GlobalTransform] });
  const mat = new Float32Array(IDENTITY_MAT4);
  let isOrtho = false;
  let fov = Math.PI / 3;
  let orthoH = 2;
  if (q.ok) {
    let found = false;
    q.value.forEach((row) => {
      if (found) return;
      found = true;
      const cam = row.get(Camera);
      writeEntityWorldMatrix(row.get(GlobalTransform), row.get(Transform), mat);
      isOrtho = cam.projection === CAMERA_PROJECTION_ORTHOGRAPHIC;
      if (typeof cam.fov === 'number' && cam.fov > 1e-4) fov = cam.fov;
      const top = typeof cam.top === 'number' ? cam.top : 1;
      const bottom = typeof cam.bottom === 'number' ? cam.bottom : -1;
      if (Math.abs(top - bottom) > 1e-4) orthoH = Math.abs(top - bottom);
    });
  }
  const right = normalize3(mat[0] ?? 1, mat[1] ?? 0, mat[2] ?? 0, 1, 0, 0);
  const up = normalize3(mat[4] ?? 0, mat[5] ?? 1, mat[6] ?? 0, 0, 1, 0);
  const forward = normalize3(-(mat[8] ?? 0), -(mat[9] ?? 0), -(mat[10] ?? 1), 0, 0, -1);
  const pos: [number, number, number] = [mat[12] ?? 0, mat[13] ?? 0, mat[14] ?? 0];
  const focalPerWorld = safeH / (2 * Math.tan(fov * 0.5));
  const worldPerPixel = orthoH / safeH;
  const sig = `${pos[0].toFixed(4)},${pos[1].toFixed(4)},${pos[2].toFixed(4)}|${right[0].toFixed(4)},${right[1].toFixed(4)},${right[2].toFixed(4)}|${up[0].toFixed(4)},${up[1].toFixed(4)},${up[2].toFixed(4)}|${isOrtho ? 1 : 0}|${focalPerWorld.toFixed(2)}|${worldPerPixel.toFixed(5)}`;
  return { pos, right, up, forward, isOrtho, focalPerWorld, worldPerPixel, sig };
}

function readTextureHandle(value: unknown): AssetHandle | undefined {
  if (typeof value === 'number' && value > 0) return value as AssetHandle;
  if (typeof value === 'object' && value !== null) {
    const tex = (value as { readonly texture?: unknown }).texture;
    if (typeof tex === 'number' && tex > 0) return tex as AssetHandle;
  }
  return undefined;
}

interface PointsBlendConfig {
  readonly color?: {
    readonly srcFactor?: GPUBlendFactor;
    readonly dstFactor?: GPUBlendFactor;
    readonly operation?: GPUBlendOperation;
  };
  readonly alpha?: {
    readonly srcFactor?: GPUBlendFactor;
    readonly dstFactor?: GPUBlendFactor;
    readonly operation?: GPUBlendOperation;
  };
}

interface PointsRenderStateLike {
  readonly depthWriteEnabled?: boolean;
  readonly fog?: boolean;
  readonly blend?: PointsBlendConfig;
}

function readBaseColorRgba(rawColor: unknown): [number, number, number, number] {
  const isSeq = Array.isArray(rawColor) || (ArrayBuffer.isView(rawColor) && 'length' in rawColor);
  if (!isSeq) return [1, 1, 1, 1];
  const seq = rawColor as ArrayLike<number>;
  if (seq.length < 3) return [1, 1, 1, 1];
  return [
    Number(seq[0] ?? 1),
    Number(seq[1] ?? 1),
    Number(seq[2] ?? 1),
    seq.length >= 4 ? Number(seq[3] ?? 1) : 1,
  ];
}

function resolvePointsBlend(
  blend: PointsBlendConfig | undefined,
  shape: PointShape,
  alpha: number,
): { readonly blendKind: PointsBlendKind; readonly blendState: GPUBlendState | undefined } {
  const isAdditive = blend?.color?.dstFactor === 'one';
  if (isAdditive) {
    return {
      blendKind: 'additive',
      blendState: {
        color: {
          srcFactor: blend?.color?.srcFactor ?? 'src-alpha',
          dstFactor: 'one',
          operation: blend?.color?.operation ?? 'add',
        },
        alpha: {
          srcFactor: blend?.alpha?.srcFactor ?? 'one',
          dstFactor: 'one',
          operation: blend?.alpha?.operation ?? 'add',
        },
      },
    };
  }
  const isAlpha = blend !== undefined || shape === 'soft' || alpha < 0.999;
  return { blendKind: isAlpha ? 'alpha' : 'opaque', blendState: undefined };
}

function resolvePointsMaterial(
  matAsset: MaterialAsset | undefined,
  shape: PointShape,
): ResolvedPointsMaterial {
  const values =
    matAsset !== undefined && 'values' in matAsset
      ? (matAsset.values as Record<string, unknown> | undefined)
      : undefined;
  const baseColor = readBaseColorRgba(values?.baseColor);
  const albedoTextureHandle = readTextureHandle(values?.baseColorTexture);
  const alphaCutoff = typeof values?.alphaCutoff === 'number' ? values.alphaCutoff : 0;
  const passes = matAsset !== undefined && 'passes' in matAsset ? matAsset.passes : undefined;
  const rs = passes?.[0]?.renderState as PointsRenderStateLike | undefined;
  const { blendKind, blendState } = resolvePointsBlend(rs?.blend, shape, baseColor[3]);
  const depthWrite =
    typeof rs?.depthWriteEnabled === 'boolean' ? rs.depthWriteEnabled : blendKind === 'opaque';
  const fog = rs?.fog !== false;
  return { baseColor, albedoTextureHandle, blendKind, blendState, depthWrite, alphaCutoff, fog };
}

function buildPointsSurfaceWgsl(shape: PointShape): string {
  const shapeCode =
    shape === 'circle'
      ? `
  let pt_sc = in.uv * 2.0 - vec2<f32>(1.0);
  if (dot(pt_sc, pt_sc) > 1.0) {
    discard;
  }`
      : shape === 'soft'
        ? `
  let pt_sc = in.uv * 2.0 - vec2<f32>(1.0);
  let pt_r2 = dot(pt_sc, pt_sc);
  if (pt_r2 > 1.0) {
    discard;
  }
  let pt_falloff = 1.0 - pt_r2;
  alpha = alpha * (pt_falloff * pt_falloff);`
        : '';
  return `  alpha = clamp(alpha * in.point_alpha, 0.0, 1.0);${shapeCode}`;
}

function computePointWorldSize(
  size: number,
  minPixelSize: number,
  sizeUnits: 'pixels' | 'world',
  worldScale: number,
  depth: number,
  camera: CameraBasis,
): number {
  if (sizeUnits === 'world') {
    let worldSize = size * worldScale;
    if (minPixelSize > 0) {
      const minWorld = camera.isOrtho
        ? minPixelSize * camera.worldPerPixel
        : (minPixelSize * depth) / camera.focalPerWorld;
      if (worldSize < minWorld) worldSize = minWorld;
    }
    return worldSize;
  }
  const px = Math.max(size, minPixelSize);
  return camera.isOrtho ? px * camera.worldPerPixel : (px * depth) / camera.focalPerWorld;
}

const QUAD_CORNERS: readonly (readonly [number, number, number, number])[] = [
  [-1, 1, 0, 0],
  [1, 1, 1, 0],
  [-1, -1, 0, 1],
  [1, -1, 1, 1],
];

function writePointQuad(
  vertices: Float32Array,
  indices: Uint32Array,
  pointIndex: number,
  wx: number,
  wy: number,
  wz: number,
  half: number,
  camera: CameraBasis,
  rgba: readonly [number, number, number, number],
  bounds: Float64Array,
): void {
  const vStart = pointIndex * 4;
  const nx = -camera.forward[0];
  const ny = -camera.forward[1];
  const nz = -camera.forward[2];
  const packedAlpha = 2 + Math.min(1, Math.max(0, rgba[3]));
  for (let c = 0; c < 4; c++) {
    const [sx, sy, u, v] = QUAD_CORNERS[c] as readonly [number, number, number, number];
    const vx = wx + (camera.right[0] * sx + camera.up[0] * sy) * half;
    const vy = wy + (camera.right[1] * sx + camera.up[1] * sy) * half;
    const vz = wz + (camera.right[2] * sx + camera.up[2] * sy) * half;
    bounds[0] = Math.min(bounds[0] ?? vx, vx);
    bounds[1] = Math.min(bounds[1] ?? vy, vy);
    bounds[2] = Math.min(bounds[2] ?? vz, vz);
    bounds[3] = Math.max(bounds[3] ?? vx, vx);
    bounds[4] = Math.max(bounds[4] ?? vy, vy);
    bounds[5] = Math.max(bounds[5] ?? vz, vz);
    const o = (vStart + c) * 12;
    vertices[o] = vx;
    vertices[o + 1] = vy;
    vertices[o + 2] = vz;
    vertices[o + 3] = nx;
    vertices[o + 4] = ny;
    vertices[o + 5] = nz;
    vertices[o + 6] = u;
    vertices[o + 7] = v;
    vertices[o + 8] = rgba[0];
    vertices[o + 9] = rgba[1];
    vertices[o + 10] = rgba[2];
    vertices[o + 11] = packedAlpha;
  }
  const iBase = pointIndex * 6;
  indices[iBase] = vStart;
  indices[iBase + 1] = vStart + 2;
  indices[iBase + 2] = vStart + 1;
  indices[iBase + 3] = vStart + 1;
  indices[iBase + 4] = vStart + 2;
  indices[iBase + 5] = vStart + 3;
}

type MeshAttrWin = NonNullable<ReturnType<typeof meshAttributeWindow>>;

function readPointScale(uv1Win: MeshAttrWin | undefined, index: number): number {
  if (uv1Win === undefined) return 1;
  return Math.max(0, uv1Win.data[uv1Win.offset + index * uv1Win.stride] ?? 1);
}

function readPointRgba(
  colorWin: MeshAttrWin | undefined,
  index: number,
): [number, number, number, number] {
  if (colorWin === undefined) return [1, 1, 1, 1];
  const base = colorWin.offset + index * colorWin.stride;
  const a = colorWin.components >= 4 ? (colorWin.data[base + 3] ?? 1) : 1;
  return [colorWin.data[base] ?? 1, colorWin.data[base + 1] ?? 1, colorWin.data[base + 2] ?? 1, a];
}

function readMatF32(m: Float32Array, index: number, fallback: number): number {
  const v = m[index];
  return v === undefined ? fallback : v;
}

function transformPoint(
  m: Float32Array,
  lx: number,
  ly: number,
  lz: number,
): [number, number, number] {
  const m0 = readMatF32(m, 0, 1);
  const m1 = readMatF32(m, 1, 0);
  const m2 = readMatF32(m, 2, 0);
  const m4 = readMatF32(m, 4, 0);
  const m5 = readMatF32(m, 5, 1);
  const m6 = readMatF32(m, 6, 0);
  const m8 = readMatF32(m, 8, 0);
  const m9 = readMatF32(m, 9, 0);
  const m10 = readMatF32(m, 10, 1);
  const m12 = readMatF32(m, 12, 0);
  const m13 = readMatF32(m, 13, 0);
  const m14 = readMatF32(m, 14, 0);
  return [
    m0 * lx + m4 * ly + m8 * lz + m12,
    m1 * lx + m5 * ly + m9 * lz + m13,
    m2 * lx + m6 * ly + m10 * lz + m14,
  ];
}

function buildPointsQuadBuffers(
  mesh: MeshAsset,
  entityWorld: Float32Array,
  camera: CameraBasis,
  size: number,
  minPixelSize: number,
  sizeUnits: 'pixels' | 'world',
):
  | {
      readonly vertices: Float32Array;
      readonly indices: Uint32Array;
      readonly boundsMin: [number, number, number];
      readonly boundsMax: [number, number, number];
    }
  | undefined {
  const posWin = meshAttributeWindow(mesh, 'position');
  if (posWin === undefined || posWin.count < 1) return undefined;
  const colorWin = meshAttributeWindow(mesh, 'color');
  const uv1Win = meshAttributeWindow(mesh, 'uv1');
  const count = posWin.count;
  const vertices = new Float32Array(count * 4 * 12);
  const indices = new Uint32Array(count * 6);
  const worldScale =
    Math.hypot(
      readMatF32(entityWorld, 0, 1),
      readMatF32(entityWorld, 1, 0),
      readMatF32(entityWorld, 2, 0),
    ) || 1;
  const bounds = new Float64Array([
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]);

  for (let i = 0; i < count; i++) {
    const pBase = posWin.offset + i * posWin.stride;
    const [wx, wy, wz] = transformPoint(
      entityWorld,
      posWin.data[pBase] ?? 0,
      posWin.data[pBase + 1] ?? 0,
      posWin.data[pBase + 2] ?? 0,
    );
    const depth = Math.max(
      (wx - camera.pos[0]) * camera.forward[0] +
        (wy - camera.pos[1]) * camera.forward[1] +
        (wz - camera.pos[2]) * camera.forward[2],
      1e-4,
    );
    const worldSize = computePointWorldSize(
      Math.max(0, size * readPointScale(uv1Win, i)),
      minPixelSize,
      sizeUnits,
      worldScale,
      depth,
      camera,
    );
    const rgba = readPointRgba(colorWin, i);
    writePointQuad(vertices, indices, i, wx, wy, wz, worldSize * 0.5, camera, rgba, bounds);
  }
  return {
    vertices,
    indices,
    boundsMin: [bounds[0] as number, bounds[1] as number, bounds[2] as number],
    boundsMax: [bounds[3] as number, bounds[4] as number, bounds[5] as number],
  };
}

/**
 * Synchronizes ECS `Points` point-sprite clouds onto `KernelSceneSource` using
 * camera-facing quads and custom unlit 4-BGL shaders.
 */
export class EcsPointsSync {
  private readonly source: KernelSceneSource;
  private readonly assetSync: EcsAssetSync;
  private readonly getViewportHeight: () => number;
  private readonly registeredShaders = new Set<string>();
  private readonly entries = new Map<number, TrackedPointsEntry>();
  private readonly worldScratch = new Float32Array(16);

  constructor(source: KernelSceneSource, assetSync: EcsAssetSync, getViewportHeight: () => number) {
    this.source = source;
    this.assetSync = assetSync;
    this.getViewportHeight = getViewportHeight;
  }

  private ensureShader(
    shape: PointShape,
    blendKind: PointsBlendKind,
    blendState: GPUBlendState | undefined,
    depthWrite: boolean,
  ): string | undefined {
    const key = `ecs:points:${shape}:${blendKind}:${depthWrite ? 1 : 0}`;
    if (this.registeredShaders.has(key)) return key;
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      unlit: true,
      extraVaryings: [{ name: 'point_alpha', type: 'f32' }],
      vsExtraVaryingsWgsl: '  out.point_alpha = clamp(tangent.w - 2.0, 0.0, 1.0);',
      fsSurfaceWgsl: buildPointsSurfaceWgsl(shape),
    });
    const depthStencil: KernelDepthStencilDesc | undefined = depthWrite
      ? undefined
      : { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' };
    const options: KernelStandardCustomShaderOptions = {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      cullMode: 'none',
      ...(blendKind === 'opaque'
        ? {}
        : blendState !== undefined
          ? { blendState }
          : { blendMode: blendKind }),
      ...(depthStencil === undefined ? {} : { depthStencil }),
    };
    const res = this.source.registerCustomShader(key, wgsl, options);
    if (!res.ok) return undefined;
    this.registeredShaders.add(key);
    return key;
  }

  sync(
    world: World,
    upserts: KernelStandardRenderObjectInput[],
    removedIds: number[],
    visibility: VisibilitySnapshot | undefined,
    excludedEntities: ReadonlySet<EntityHandle> | undefined,
  ): void {
    const q = world.query({
      read: [Points, MeshFilter, MeshRenderer, Transform],
      optional: [GlobalTransform],
    });
    if (!q.ok) return;
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return;
    const seen = new Set<number>();
    let camera: CameraBasis | undefined;

    q.value.forEach((row) => {
      const entity = row.entity;
      const entityId = Number(entity);
      if (visibility?.effective(entity) === 'hidden' || excludedEntities?.has(entity) === true) {
        return;
      }
      camera ??= readCameraBasis(world, this.getViewportHeight());
      this.syncSingleRow(
        world,
        registry,
        entityId,
        row.get(Points),
        row.get(MeshFilter),
        row.get(MeshRenderer),
        row.get(GlobalTransform),
        row.get(Transform),
        camera,
        seen,
        upserts,
      );
    });

    for (const [entityId, entry] of this.entries) {
      if (seen.has(entityId)) continue;
      this.source.removeMesh(entry.meshKey);
      this.source.removeMaterial(entry.materialKey);
      this.entries.delete(entityId);
      removedIds.push(entry.derivedId);
    }
  }

  private getOrCreateEntry(entityId: number): TrackedPointsEntry {
    let entry = this.entries.get(entityId);
    if (entry === undefined) {
      entry = {
        derivedId: POINTS_ENTITY_BASE + entityId,
        meshKey: `points:mesh:${entityId}`,
        materialKey: `points:mat:${entityId}`,
        geometrySig: '',
        materialSig: '',
      };
      this.entries.set(entityId, entry);
    }
    return entry;
  }

  private syncEntryGeometry(
    registry: AssetRegistryLike,
    entry: TrackedPointsEntry,
    meshHandle: AssetHandle,
    size: number,
    minPixelSize: number,
    sizeUnits: 'pixels' | 'world',
    camera: CameraBasis,
    nextGeomSig: string,
  ): 'unchanged' | 'updated' | 'failed' {
    if (entry.geometrySig === nextGeomSig) return 'unchanged';
    const meshAsset = readAssetSnapshot<MeshAsset>(registry, meshHandle);
    if (meshAsset === undefined) return 'failed';
    const built = buildPointsQuadBuffers(
      meshAsset,
      this.worldScratch,
      camera,
      size,
      minPixelSize,
      sizeUnits,
    );
    if (built === undefined) return 'failed';
    if (entry.geometrySig !== '') {
      this.source.removeMesh(entry.meshKey);
    }
    const uploaded = this.source.ensureMesh({
      key: entry.meshKey,
      vertices: built.vertices,
      indices: built.indices,
      boundsMin: built.boundsMin,
      boundsMax: built.boundsMax,
    });
    if (!uploaded.ok) return 'failed';
    entry.geometrySig = nextGeomSig;
    return 'updated';
  }

  private syncEntryMaterial(
    world: World,
    registry: AssetRegistryLike,
    entry: TrackedPointsEntry,
    matHandle: AssetHandle | undefined,
    shape: PointShape,
    nextMatSig: string,
  ): 'unchanged' | 'updated' | 'failed' {
    if (entry.materialSig === nextMatSig) return 'unchanged';
    const matAsset =
      matHandle !== undefined ? readAssetSnapshot<MaterialAsset>(registry, matHandle) : undefined;
    const resolved = resolvePointsMaterial(matAsset, shape);
    const shaderKey = this.ensureShader(
      shape,
      resolved.blendKind,
      resolved.blendState,
      resolved.depthWrite,
    );
    if (shaderKey === undefined) return 'failed';
    const baseColorTextureKey =
      resolved.albedoTextureHandle !== undefined
        ? this.assetSync.ensureTextureHandle(world, resolved.albedoTextureHandle)
        : undefined;
    if (entry.materialSig !== '') {
      this.source.removeMaterial(entry.materialKey);
    }
    const matRes = this.source.ensureMaterial({
      key: entry.materialKey,
      baseColor: resolved.baseColor,
      ...(baseColorTextureKey === undefined ? {} : { baseColorTextureKey }),
      vertexColors: true,
      unlit: true,
      doubleSided: true,
      transparent: resolved.blendKind !== 'opaque',
      additive: resolved.blendKind === 'additive',
      depthWrite: resolved.depthWrite,
      alphaCutoff: resolved.alphaCutoff,
      fog: resolved.fog,
      customShaderKey: shaderKey,
    });
    if (!matRes.ok) return 'failed';
    entry.materialSig = nextMatSig;
    return 'updated';
  }

  private formatWorldSignature(): string {
    const m = this.worldScratch;
    return `${readMatF32(m, 0, 1).toFixed(4)},${readMatF32(m, 5, 1).toFixed(4)},${readMatF32(m, 10, 1).toFixed(4)},${readMatF32(m, 12, 0).toFixed(4)},${readMatF32(m, 13, 0).toFixed(4)},${readMatF32(m, 14, 0).toFixed(4)}`;
  }

  private syncSingleRow(
    world: World,
    registry: AssetRegistryLike,
    entityId: number,
    points: {
      readonly size: number;
      readonly minPixelSize: number;
      readonly sizeUnits: number;
      readonly shape: number;
    },
    filter: { readonly assetHandle: AssetHandle },
    renderer: {
      readonly materials: readonly AssetHandle[];
      readonly renderLayers: number;
      readonly lightingChannels?: number;
    },
    gt: { readonly world: ArrayLike<number> } | undefined,
    transform: {
      readonly pos: ArrayLike<number>;
      readonly quat: ArrayLike<number>;
      readonly scale: ArrayLike<number>;
    },
    camera: CameraBasis,
    seen: Set<number>,
    upserts: KernelStandardRenderObjectInput[],
  ): void {
    const meshHandle = filter.assetHandle;
    if (Number(meshHandle) === 0) return;
    const meshRevRes = registry.revision(meshHandle);
    if (!meshRevRes.ok) return;
    const shape = pointShapeFromU32(points.shape ?? PointShapeValue.square) ?? 'square';
    const sizeUnits =
      pointSizeUnitsFromU32(points.sizeUnits ?? PointSizeUnitsValue.pixels) ?? 'pixels';
    const matHandle = renderer.materials[0];
    const matRevRes = matHandle !== undefined ? registry.revision(matHandle) : undefined;
    const matRev = matRevRes?.ok ? matRevRes.value : 0;

    writeEntityWorldMatrix(gt, transform, this.worldScratch);
    const entry = this.getOrCreateEntry(entityId);
    const nextGeomSig = `${Number(meshHandle)}:${meshRevRes.value}:${points.size}:${points.minPixelSize}:${sizeUnits}:${this.formatWorldSignature()}:${camera.sig}`;
    const nextMatSig = `${Number(matHandle ?? 0)}:${matRev}:${shape}`;

    const geomState = this.syncEntryGeometry(
      registry,
      entry,
      meshHandle,
      points.size,
      points.minPixelSize,
      sizeUnits,
      camera,
      nextGeomSig,
    );
    if (geomState === 'failed') return;

    const matState = this.syncEntryMaterial(world, registry, entry, matHandle, shape, nextMatSig);
    if (matState === 'failed') return;

    seen.add(entityId);
    if (geomState === 'updated' || matState === 'updated') {
      upserts.push({
        entityId: entry.derivedId,
        meshKey: entry.meshKey,
        submeshIndex: 0,
        materialKey: entry.materialKey,
        worldMatrix: IDENTITY_MAT4,
        visible: true,
        castShadow: false,
        receiveShadow: false,
        frustumCulled: false,
        layerMask: renderer.renderLayers >>> 0 || 1,
        lightingChannels:
          renderer.lightingChannels === undefined ? 0xffff_ffff : renderer.lightingChannels >>> 0,
      });
    }
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      this.source.removeMesh(entry.meshKey);
      this.source.removeMaterial(entry.materialKey);
    }
    this.entries.clear();
    this.registeredShaders.clear();
  }
}
