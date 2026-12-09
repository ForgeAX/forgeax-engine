// Automatic synchronization of ECS derived-geometry components (`GlyphText` MSDF labels and
// `Tilemap` tile layers) into `KernelSceneSource` so text and 2D tilemaps render natively on
// `KernelRenderHost` without writing synthetic `MeshFilter` / `MeshRenderer` components.

import type { World } from '@forgeax/engine-ecs';
import { buildGlyphMeshAsset, layoutGlyphText } from '@forgeax/engine-graphics-extras';
import {
  buildKernel4BglCustomSurfaceWgsl,
  type KernelResourceKey,
  type KernelSceneSource,
  type KernelStandardRenderObjectInput,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, FontAsset, TilesetAsset } from '@forgeax/engine-types';
import { Camera } from '../components/camera';
import { GlyphText } from '../components/glyph-text';
import { Layer } from '../components/layer';
import { Tilemap } from '../components/tilemap';
import {
  type TilemapCellGeometry,
  tilemapCellGeometry,
  tilemapChunks,
  tilemapMesh,
  tilemapSource,
} from '../tilemap-geometry';
import type { EcsAssetSync } from './ecs-asset-sync';

const MSDF_SHADER_KEY = 'ecs:msdf-text';
// Derived entity IDs sit above standard ECS entity indices (2^28) to avoid collisions.
const GLYPH_ENTITY_BASE = 0x2000_0000;
const TILEMAP_ENTITY_BASE = 0x2800_0000;

const MSDF_SURFACE_FS_WGSL = /* wgsl */ `
  let msd = tex.rgb;
  let sd = max(min(msd.r, msd.g), min(max(msd.r, msd.g), msd.b));
  let unit_range = vec2<f32>(u_mat.extra[0].x) / max(u_mat.extra[0].yz, vec2<f32>(1.0));
  let screen_tex_size = vec2<f32>(1.0) / max(fwidth(mat_uv), vec2<f32>(1e-5));
  let px_range = max(0.5 * dot(unit_range, screen_tex_size), 1.0);
  let cov = clamp((sd - 0.5) * px_range + 0.5, 0.0, 1.0);
  alpha = cov * clamp(u_mat.albedo.a * in.tint.a, 0.0, 1.0);
  if (alpha <= 0.002) {
    discard;
  }
  base = u_mat.albedo.rgb * in.tint.rgb;
`;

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

function readVec3(
  arr: ArrayLike<number>,
  d0: number,
  d1: number,
  d2: number,
): [number, number, number] {
  return [Number(arr[0] ?? d0), Number(arr[1] ?? d1), Number(arr[2] ?? d2)];
}

function writeTrsMatrix(
  pos: ArrayLike<number>,
  quat: ArrayLike<number>,
  scale: ArrayLike<number>,
  out: Float32Array,
): void {
  const [px, py, pz] = readVec3(pos, 0, 0, 0);
  const [qx, qy, qz] = readVec3(quat, 0, 0, 0);
  const qw = Number(quat[3] ?? 1);
  const [sx, sy, sz] = readVec3(scale, 1, 1, 1);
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
  t:
    | {
        readonly pos: ArrayLike<number>;
        readonly quat: ArrayLike<number>;
        readonly scale: ArrayLike<number>;
      }
    | undefined,
  out: Float32Array,
): void {
  if (gt !== undefined && gt.world.length >= 16) {
    for (let i = 0; i < 16; i++) out[i] = Number(gt.world[i] ?? 0);
    return;
  }
  if (t !== undefined) {
    writeTrsMatrix(t.pos, t.quat, t.scale, out);
    return;
  }
  out.fill(0);
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
}

function buildBillboardMatrix(
  anchorX: number,
  anchorY: number,
  anchorZ: number,
  camX: number,
  camY: number,
  camZ: number,
): Float32Array {
  let fx = camX - anchorX;
  let fy = camY - anchorY;
  let fz = camZ - anchorZ;
  const fLen = Math.hypot(fx, fy, fz);
  if (fLen > 1e-6) {
    fx /= fLen;
    fy /= fLen;
    fz /= fLen;
  } else {
    fx = 0;
    fy = 0;
    fz = 1;
  }
  const upRefY = Math.abs(fy) > 0.999 ? 0 : 1;
  const upRefZ = Math.abs(fy) > 0.999 ? 1 : 0;
  let rx = upRefY * fz - upRefZ * fy;
  let ry = upRefZ * fx;
  let rz = -upRefY * fx;
  const rLen = Math.hypot(rx, ry, rz);
  if (rLen > 1e-6) {
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;
  } else {
    rx = 1;
    ry = 0;
    rz = 0;
  }
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;
  return new Float32Array([
    rx,
    ry,
    rz,
    0,
    ux,
    uy,
    uz,
    0,
    fx,
    fy,
    fz,
    0,
    anchorX,
    anchorY,
    anchorZ,
    1,
  ]);
}

function readCameraWorldPosition(world: World): readonly [number, number, number] {
  const q = world.query({ read: [Camera, Transform], optional: [GlobalTransform] });
  if (!q.ok) return [0, 0, 5];
  let found: readonly [number, number, number] | undefined;
  q.value.forEach((row) => {
    if (found !== undefined) return;
    const gt = row.get(GlobalTransform);
    if (gt !== undefined && gt.world.length >= 16) {
      found = [Number(gt.world[12] ?? 0), Number(gt.world[13] ?? 0), Number(gt.world[14] ?? 0)];
      return;
    }
    const t = row.get(Transform);
    found = [Number(t.pos[0] ?? 0), Number(t.pos[1] ?? 0), Number(t.pos[2] ?? 0)];
  });
  return found ?? [0, 0, 5];
}

function resolveGlyphWorldMatrix(
  worldOriented: boolean,
  gt: { readonly world: ArrayLike<number> } | undefined,
  t: {
    readonly pos: ArrayLike<number>;
    readonly quat: ArrayLike<number>;
    readonly scale: ArrayLike<number>;
  },
  camPos: readonly [number, number, number],
): Float32Array {
  const baseMat = new Float32Array(16);
  writeEntityWorldMatrix(gt, t, baseMat);
  if (worldOriented) return baseMat;
  return buildBillboardMatrix(
    baseMat[12] ?? 0,
    baseMat[13] ?? 0,
    baseMat[14] ?? 0,
    camPos[0],
    camPos[1],
    camPos[2],
  );
}

function readGlyphColor(color: ArrayLike<number>): readonly [number, number, number, number] {
  return [
    Number(color[0] ?? 1),
    Number(color[1] ?? 1),
    Number(color[2] ?? 1),
    Number(color[3] ?? 1),
  ];
}

interface TrackedGlyphEntry {
  readonly derivedId: number;
  readonly meshKey: string;
  readonly materialKey: string;
  layoutSig: string;
  materialSig: string;
}

interface TrackedTilemapEntry {
  readonly derivedId: number;
  readonly meshKey: string;
  readonly materialKey: string;
  contentSig: string;
}

export interface DerivedGeometrySyncResult {
  readonly upserts: readonly KernelStandardRenderObjectInput[];
  readonly removedIds: readonly number[];
  readonly hasTransparent: boolean;
}

/**
 * Synchronizes ECS `GlyphText` (MSDF) and `Tilemap` entities into `KernelSceneSource` meshes,
 * materials, and derived render objects.
 */
export class EcsDerivedGeometrySync {
  private readonly source: KernelSceneSource;
  private readonly assetSync: EcsAssetSync;
  private msdfShaderRegistered = false;
  private readonly glyphEntries = new Map<number, TrackedGlyphEntry>();
  private readonly tilemapEntries = new Map<number, TrackedTilemapEntry>();

  constructor(source: KernelSceneSource, assetSync: EcsAssetSync) {
    this.source = source;
    this.assetSync = assetSync;
  }

  private ensureMsdfShader(): boolean {
    if (this.msdfShaderRegistered) return true;
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 1,
      unlit: true,
      fsSurfaceWgsl: MSDF_SURFACE_FS_WGSL,
    });
    const res = this.source.registerCustomShader(MSDF_SHADER_KEY, wgsl, {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      blendMode: 'alpha',
      cullMode: 'none',
    });
    if (res.ok) {
      this.msdfShaderRegistered = true;
      return true;
    }
    return false;
  }

  sync(world: World): DerivedGeometrySyncResult {
    const upserts: KernelStandardRenderObjectInput[] = [];
    const removedIds: number[] = [];
    this.syncGlyphText(world, upserts, removedIds);
    this.syncTilemaps(world, upserts, removedIds);
    return {
      upserts,
      removedIds,
      hasTransparent: this.glyphEntries.size > 0 || this.tilemapEntries.size > 0,
    };
  }

  private syncGlyphText(
    world: World,
    upserts: KernelStandardRenderObjectInput[],
    removedIds: number[],
  ): void {
    const q = world.query({ read: [GlyphText, Transform], optional: [GlobalTransform, Layer] });
    if (!q.ok) return;
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return;
    const camPos = readCameraWorldPosition(world);
    const seen = new Set<number>();

    q.value.forEach((row) => {
      this.syncSingleGlyphRow(
        world,
        registry,
        Number(row.entity),
        row.get(GlyphText),
        row.get(GlobalTransform),
        row.get(Transform),
        row.get(Layer),
        camPos,
        seen,
        upserts,
      );
    });

    for (const [entity, entry] of this.glyphEntries) {
      if (seen.has(entity)) continue;
      this.source.removeMesh(entry.meshKey);
      this.source.removeMaterial(entry.materialKey);
      this.glyphEntries.delete(entity);
      removedIds.push(entry.derivedId);
    }
  }

  private ensureGlyphResources(
    entry: TrackedGlyphEntry,
    font: FontAsset,
    text: string,
    fontSize: number,
    layoutSig: string,
    atlasKey: KernelResourceKey,
    atlasRev: number,
    color: readonly [number, number, number, number],
  ): boolean {
    if (entry.layoutSig !== layoutSig) {
      if (entry.layoutSig.length > 0) this.source.removeMesh(entry.meshKey);
      const meshAsset = buildGlyphMeshAsset(layoutGlyphText(font, text, fontSize));
      if (!this.assetSync.ensureSyntheticMesh(entry.meshKey, meshAsset)) return false;
      entry.layoutSig = layoutSig;
    }
    const distRange = font.common.distanceRange || font.common.pxRange || 4;
    const atlasW = font.common.atlasWidth || 256;
    const atlasH = font.common.atlasHeight || 256;
    const materialSig = `${atlasKey}:${atlasRev}:${distRange}:${atlasW}x${atlasH}:${color[0]},${color[1]},${color[2]},${color[3]}`;
    if (entry.materialSig !== materialSig) {
      if (entry.materialSig.length > 0) this.source.removeMaterial(entry.materialKey);
      this.source.ensureMaterial({
        key: entry.materialKey,
        baseColor: color,
        metallic: 0,
        roughness: 1,
        unlit: true,
        doubleSided: true,
        cullMode: 'none',
        transparent: true,
        alphaMode: 'blend',
        depthWrite: false,
        fog: false,
        baseColorTextureKey: atlasKey,
        customShaderKey: MSDF_SHADER_KEY,
        extraParams: new Float32Array([distRange, atlasW, atlasH, 0]),
      });
      entry.materialSig = materialSig;
    }
    return true;
  }

  private syncSingleGlyphRow(
    world: World,
    registry: AssetRegistryLike,
    entity: number,
    glyph: {
      readonly fontHandle: AssetHandle;
      readonly text: string;
      readonly fontSize: number;
      readonly worldOriented: boolean;
      readonly color: ArrayLike<number>;
    },
    gt: { readonly world: ArrayLike<number> } | undefined,
    t: {
      readonly pos: ArrayLike<number>;
      readonly quat: ArrayLike<number>;
      readonly scale: ArrayLike<number>;
    },
    layer: { readonly value: number } | undefined,
    camPos: readonly [number, number, number],
    seen: Set<number>,
    upserts: KernelStandardRenderObjectInput[],
  ): void {
    if (Number(glyph.fontHandle) <= 0 || glyph.text.length === 0) return;
    if (!Number.isFinite(glyph.fontSize) || glyph.fontSize <= 0) return;
    const font = readAssetSnapshot<FontAsset>(registry, glyph.fontHandle);
    if (font === undefined || font.kind !== 'font' || typeof font.atlas !== 'number') return;
    const atlasHandle = font.atlas as unknown as AssetHandle;
    const atlasKey = this.assetSync.ensureTextureHandle(world, atlasHandle);
    if (atlasKey === undefined || !this.ensureMsdfShader()) return;
    const atlasRevRes = registry.revision(atlasHandle);
    const atlasRev = atlasRevRes.ok ? atlasRevRes.value : 0;

    seen.add(entity);
    const derivedId = GLYPH_ENTITY_BASE + entity;
    let entry = this.glyphEntries.get(entity);
    if (entry === undefined) {
      entry = {
        derivedId,
        meshKey: `glyph_mesh:${entity}`,
        materialKey: `glyph_mat:${entity}`,
        layoutSig: '',
        materialSig: '',
      };
      this.glyphEntries.set(entity, entry);
    }
    const fontRev = registry.revision(glyph.fontHandle);
    const layoutSig = `${Number(glyph.fontHandle)}:${fontRev.ok ? fontRev.value : 0}:${glyph.fontSize}:${glyph.text}`;
    const color = readGlyphColor(glyph.color);
    if (
      !this.ensureGlyphResources(
        entry,
        font,
        glyph.text,
        glyph.fontSize,
        layoutSig,
        atlasKey,
        atlasRev,
        color,
      )
    ) {
      return;
    }

    const worldMatrix = resolveGlyphWorldMatrix(glyph.worldOriented, gt, t, camPos);
    upserts.push({
      entityId: derivedId,
      meshKey: entry.meshKey,
      materialKey: entry.materialKey,
      worldMatrix,
      castShadow: false,
      receiveShadow: false,
      queue: 3000,
      layerMask: layer !== undefined ? layer.value >>> 0 || 1 : 1,
    });
  }

  private syncTilemaps(
    world: World,
    upserts: KernelStandardRenderObjectInput[],
    removedIds: number[],
  ): void {
    const q = world.query({ read: [Tilemap, Transform], optional: [GlobalTransform] });
    if (!q.ok) return;
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return;
    const seen = new Set<number>();

    q.value.forEach((row) => {
      const entity = Number(row.entity);
      let src: ReturnType<typeof tilemapSource>;
      try {
        src = tilemapSource(world, row.entity);
      } catch {
        return;
      }
      if (src === undefined) return;
      const tileset = readAssetSnapshot<TilesetAsset>(registry, src.tileset);
      if (tileset === undefined || tileset.kind !== 'tileset') return;
      const tsRev = registry.revision(src.tileset);
      const revNum = tsRev.ok ? tsRev.value : 0;

      const byAtlas = collectTilemapCellsByAtlas(src, tileset);
      if (byAtlas.size === 0) return;

      const worldMatrix = new Float32Array(16);
      writeEntityWorldMatrix(row.get(GlobalTransform), row.get(Transform), worldMatrix);
      const queue = 3000 + Math.max(-200, Math.min(200, src.layerOrder));

      for (const [atlasIdx, cells] of byAtlas) {
        const atlasHandle = tileset.atlases[atlasIdx] ?? tileset.atlases[0];
        if (typeof atlasHandle !== 'number') continue;
        const atlasKey = this.assetSync.ensureTextureHandle(
          world,
          atlasHandle as unknown as AssetHandle,
        );
        if (atlasKey === undefined) continue;
        const atlasRevRes = registry.revision(atlasHandle as unknown as AssetHandle);
        const atlasRev = atlasRevRes.ok ? atlasRevRes.value : 0;

        const entryKey = entity * 64 + atlasIdx;
        const derivedId = TILEMAP_ENTITY_BASE + entryKey;
        const meshKey = `tilemap_mesh:${entity}:${atlasIdx}`;
        const materialKey = `tilemap_mat:${entity}:${atlasIdx}`;
        const contentSig = `${computeTilemapSig(src, revNum, atlasKey)}:${atlasRev}:${atlasIdx}:${cells.length}`;

        let entry = this.tilemapEntries.get(entryKey);
        if (entry === undefined) {
          entry = { derivedId, meshKey, materialKey, contentSig: '' };
          this.tilemapEntries.set(entryKey, entry);
        }
        if (entry.contentSig !== contentSig) {
          if (entry.contentSig.length > 0) {
            this.source.removeMesh(meshKey);
            this.source.removeMaterial(materialKey);
          }
          const meshAsset = tilemapMesh(tileset, cells);
          if (!this.assetSync.ensureSyntheticMesh(meshKey, meshAsset)) continue;
          this.source.ensureMaterial({
            key: materialKey,
            baseColor: [1, 1, 1, 1],
            metallic: 0,
            roughness: 1,
            unlit: true,
            doubleSided: true,
            cullMode: 'none',
            transparent: true,
            alphaMode: 'blend',
            depthWrite: false,
            fog: false,
            baseColorTextureKey: atlasKey,
          });
          entry.contentSig = contentSig;
        }

        seen.add(entryKey);
        upserts.push({
          entityId: derivedId,
          meshKey,
          materialKey,
          worldMatrix,
          castShadow: false,
          receiveShadow: false,
          queue,
        });
      }
    });

    for (const [entryKey, entry] of this.tilemapEntries) {
      if (seen.has(entryKey)) continue;
      this.source.removeMesh(entry.meshKey);
      this.source.removeMaterial(entry.materialKey);
      this.tilemapEntries.delete(entryKey);
      removedIds.push(entry.derivedId);
    }
  }

  clear(): void {
    for (const entry of this.glyphEntries.values()) {
      this.source.removeMesh(entry.meshKey);
      this.source.removeMaterial(entry.materialKey);
    }
    this.glyphEntries.clear();
    for (const entry of this.tilemapEntries.values()) {
      this.source.removeMesh(entry.meshKey);
      this.source.removeMaterial(entry.materialKey);
    }
    this.tilemapEntries.clear();
    this.msdfShaderRegistered = false;
  }
}

function collectTilemapCellsByAtlas(
  src: NonNullable<ReturnType<typeof tilemapSource>>,
  tileset: TilesetAsset,
): Map<number, TilemapCellGeometry[]> {
  const byAtlas = new Map<number, TilemapCellGeometry[]>();
  for (const chunk of tilemapChunks(src)) {
    for (const cell of chunk.cells) {
      const g = tilemapCellGeometry(src, tileset, cell);
      if (g === undefined) continue;
      const atlasIdx = tileset.regions[g.regionIndex]?.atlasIndex ?? 0;
      let bucket = byAtlas.get(atlasIdx);
      if (bucket === undefined) {
        bucket = [];
        byAtlas.set(atlasIdx, bucket);
      }
      bucket.push(g);
    }
  }
  return byAtlas;
}

function computeTilemapSig(
  src: NonNullable<ReturnType<typeof tilemapSource>>,
  tilesetRev: number,
  atlasKey: KernelResourceKey,
): string {
  let hash = 2166136261;
  for (let i = 0; i < src.tiles.length; i++) {
    hash ^= src.tiles[i] ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return `${Number(src.tileset)}:${tilesetRev}:${String(atlasKey)}:${src.cols}x${src.rows}:${src.tileSize[0]}x${src.tileSize[1]}:${src.layerOrder}:${hash >>> 0}`;
}
