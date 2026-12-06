// Automatic synchronization of ECS `Terrain` heightfield entities onto `KernelSceneSource`
// plus submitted-section extraction for `querySubmittedTerrainHeight(receipt, request)`.

import type { World } from '@forgeax/engine-ecs';
import type {
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardRenderObjectInput,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { Terrain, terrainHeightAtlas, terrainHeightMipOffset } from '@forgeax/engine-terrain';
import type { AssetHandle, MaterialAsset, TerrainAsset, TextureAsset } from '@forgeax/engine-types';
import { ShadowParticipation } from '../components/shadow-participation';
import type { SubmittedTerrainSection } from '../terrain/submitted';

const TERRAIN_ENTITY_BASE = 0x3000_0000;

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
  try {
    const readRes = snapRes.value.read<T>(Number(handle));
    return readRes.ok ? readRes.value : undefined;
  } finally {
    snapRes.value.dispose();
  }
}

const DEFAULT_LAYER_PALETTE: readonly (readonly [number, number, number])[] = [
  [0.42, 0.48, 0.32],
  [0.54, 0.46, 0.36],
  [0.46, 0.45, 0.43],
  [0.72, 0.72, 0.74],
];

function extractTexHandleFromMatVal(val: unknown): AssetHandle | undefined {
  if (typeof val === 'number' && val > 0) return val as unknown as AssetHandle;
  if (val !== null && val !== undefined && typeof val === 'object' && 'texture' in val) {
    const tex = (val as { readonly texture?: unknown }).texture;
    if (typeof tex === 'number' && tex > 0) return tex as unknown as AssetHandle;
  }
  return undefined;
}

function sampleTextureMeanRgb(
  registry: AssetRegistryLike,
  val: unknown,
): { readonly rgb: readonly [number, number, number]; readonly rev: number } {
  const handle = extractTexHandleFromMatVal(val);
  if (handle === undefined) return { rgb: [1, 1, 1], rev: 0 };
  const revRes = registry.revision(handle);
  if (!revRes.ok) return { rgb: [1, 1, 1], rev: 0 };
  const tex = readAssetSnapshot<TextureAsset>(registry, handle);
  if (tex === undefined || tex.kind !== 'texture' || tex.data.byteLength < 4) {
    return { rgb: [1, 1, 1], rev: revRes.value };
  }
  const texelCount = Math.min(64, Math.floor(tex.data.byteLength / 4));
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < texelCount; i++) {
    const o = i * 4;
    r += (tex.data[o] ?? 255) / 255;
    g += (tex.data[o + 1] ?? 255) / 255;
    b += (tex.data[o + 2] ?? 255) / 255;
  }
  return {
    rgb: [r / texelCount, g / texelCount, b / texelCount],
    rev: revRes.value,
  };
}

function resolveLayerAppearance(
  registry: AssetRegistryLike,
  asset: TerrainAsset,
): {
  readonly colors: readonly (readonly [number, number, number])[];
  readonly emissives: readonly (readonly [number, number, number])[];
  readonly revKey: string;
} {
  const colors: (readonly [number, number, number])[] = [];
  const emissives: (readonly [number, number, number])[] = [];
  const revs: string[] = [];
  for (let index = 0; index < asset.layers.length; index++) {
    const layer = asset.layers[index] as TerrainAsset['layers'][number];
    const handle =
      typeof layer.material === 'number'
        ? (layer.material as unknown as AssetHandle)
        : typeof layer.material === 'string'
          ? registry.findByGuid?.(layer.material)
          : undefined;
    if (handle !== undefined) {
      const matRev = registry.revision(handle);
      const mat = readAssetSnapshot<MaterialAsset>(registry, handle);
      const vals = mat?.values;
      const baseTex = sampleTextureMeanRgb(registry, vals?.baseColorTexture);
      const emisTex = sampleTextureMeanRgb(registry, vals?.emissiveTexture);
      revs.push(`${matRev.ok ? matRev.value : 0}:${baseTex.rev}:${emisTex.rev}`);
      const bc = vals?.baseColor;
      const baseRgb: readonly [number, number, number] =
        Array.isArray(bc) && bc.length >= 3
          ? [
              Number(bc[0] ?? 0.5) * baseTex.rgb[0],
              Number(bc[1] ?? 0.5) * baseTex.rgb[1],
              Number(bc[2] ?? 0.5) * baseTex.rgb[2],
            ]
          : (DEFAULT_LAYER_PALETTE[index % DEFAULT_LAYER_PALETTE.length] ?? [0.45, 0.5, 0.35]);
      colors.push(baseRgb);
      const em = vals?.emissive;
      const emInt = typeof vals?.emissiveIntensity === 'number' ? vals.emissiveIntensity : 1;
      const emRgb: readonly [number, number, number] =
        Array.isArray(em) && em.length >= 3
          ? [
              Number(em[0] ?? 0) * emInt * emisTex.rgb[0],
              Number(em[1] ?? 0) * emInt * emisTex.rgb[1],
              Number(em[2] ?? 0) * emInt * emisTex.rgb[2],
            ]
          : [0, 0, 0];
      emissives.push(emRgb);
      continue;
    }
    revs.push('0:0:0');
    colors.push(DEFAULT_LAYER_PALETTE[index % DEFAULT_LAYER_PALETTE.length] ?? [0.45, 0.5, 0.35]);
    emissives.push([0, 0, 0]);
  }
  return { colors, emissives, revKey: revs.join(',') };
}

function computeWeightedTerrainEmissive(
  asset: TerrainAsset,
  emissives: readonly (readonly [number, number, number])[],
): readonly [number, number, number] {
  const layerCount = emissives.length;
  if (layerCount === 0) return [0, 0, 0];
  const sampleCount = Math.max(1, asset.columns * asset.rows);
  let er = 0;
  let eg = 0;
  let eb = 0;
  for (let s = 0; s < sampleCount; s++) {
    const [r, g, b] = blendVertexColor(asset, emissives, s);
    er += r;
    eg += g;
    eb += b;
  }
  return [er / sampleCount, eg / sampleCount, eb / sampleCount];
}

function blendVertexColor(
  asset: TerrainAsset,
  colors: readonly (readonly [number, number, number])[],
  sampleIdx: number,
): readonly [number, number, number] {
  const layerCount = colors.length;
  if (layerCount === 0) return [0.45, 0.5, 0.35];
  if (layerCount === 1 || asset.weights.length < (sampleIdx + 1) * layerCount) {
    return colors[0] ?? [0.45, 0.5, 0.35];
  }
  let r = 0;
  let g = 0;
  let b = 0;
  let total = 0;
  const base = sampleIdx * layerCount;
  for (let l = 0; l < layerCount; l++) {
    const w = Math.max(0, asset.weights[base + l] ?? 0);
    const c = colors[l] ?? [0.5, 0.5, 0.5];
    r += c[0] * w;
    g += c[1] * w;
    b += c[2] * w;
    total += w;
  }
  if (total <= 1e-5) return colors[0] ?? [0.45, 0.5, 0.35];
  const inv = 1 / total;
  return [r * inv, g * inv, b * inv];
}

function buildTerrainMeshData(
  asset: TerrainAsset,
  colors: readonly (readonly [number, number, number])[],
): {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} {
  const cols = Math.max(2, asset.columns | 0);
  const rows = Math.max(2, asset.rows | 0);
  const spacing = asset.spacing;
  const heights = asset.heights;
  const vertCount = cols * rows;
  const vertices = new Float32Array(vertCount * 12);
  let minY = Infinity;
  let maxY = -Infinity;

  const hAt = (x: number, z: number): number => {
    const cx = Math.max(0, Math.min(cols - 1, x));
    const cz = Math.max(0, Math.min(rows - 1, z));
    return heights[cz * cols + cx] ?? 0;
  };

  for (let z = 0; z < rows; z++) {
    for (let x = 0; x < cols; x++) {
      const idx = z * cols + x;
      const y = heights[idx] ?? 0;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      const hL = hAt(x - 1, z);
      const hR = hAt(x + 1, z);
      const hD = hAt(x, z - 1);
      const hU = hAt(x, z + 1);
      const spanX = (x === 0 || x === cols - 1 ? 1 : 2) * spacing;
      const spanZ = (z === 0 || z === rows - 1 ? 1 : 2) * spacing;
      const nx = (hL - hR) / spanX;
      const nz = (hD - hU) / spanZ;
      const nLen = Math.hypot(nx, 1, nz) || 1;

      const [cr, cg, cb] = blendVertexColor(asset, colors, idx);
      const o = idx * 12;
      vertices[o] = x * spacing;
      vertices[o + 1] = y;
      vertices[o + 2] = z * spacing;
      vertices[o + 3] = nx / nLen;
      vertices[o + 4] = 1 / nLen;
      vertices[o + 5] = nz / nLen;
      vertices[o + 6] = x / (cols - 1);
      vertices[o + 7] = z / (rows - 1);
      // Tangent slot with w = 2.0 carries per-vertex linear RGB in Kernel 4-BGL shaders.
      vertices[o + 8] = cr;
      vertices[o + 9] = cg;
      vertices[o + 10] = cb;
      vertices[o + 11] = 2.0;
    }
  }

  const quadCount = (cols - 1) * (rows - 1);
  const indices = new Uint32Array(quadCount * 6);
  let w = 0;
  for (let z = 0; z < rows - 1; z++) {
    for (let x = 0; x < cols - 1; x++) {
      const a = z * cols + x;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      indices[w++] = a;
      indices[w++] = c;
      indices[w++] = b;
      indices[w++] = b;
      indices[w++] = c;
      indices[w++] = d;
    }
  }

  return {
    vertices,
    indices,
    boundsMin: [0, Number.isFinite(minY) ? minY : 0, 0],
    boundsMax: [(cols - 1) * spacing, Number.isFinite(maxY) ? maxY : 1, (rows - 1) * spacing],
  };
}

function readEntityTranslation(world: World, entity: number): readonly [number, number, number] {
  const gt = world.get(entity as never, GlobalTransform);
  if (gt.ok && gt.value.world.length >= 16) {
    return [gt.value.world[12] ?? 0, gt.value.world[13] ?? 0, gt.value.world[14] ?? 0];
  }
  const tr = world.get(entity as never, Transform);
  if (tr.ok) {
    return [tr.value.pos[0] ?? 0, tr.value.pos[1] ?? 0, tr.value.pos[2] ?? 0];
  }
  return [0, 0, 0];
}

function extractSectionHeightBytes(
  registry: AssetRegistryLike,
  asset: TerrainAsset,
  sectionIndex: number,
  atlas: ReturnType<typeof terrainHeightAtlas>,
): Uint8Array {
  const n = asset.subsectionVertices;
  const totalBytes = terrainHeightMipOffset(n, n, Math.log2(n) + 1);
  const heights = new Uint8Array(totalBytes);
  const section = asset.sections[sectionIndex];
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
  // Fallback: pack mip-0 heights directly from `asset.heights`.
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
  const q = world.query({ read: [Terrain] });
  if (!q.ok) return [];
  const out: SubmittedTerrainSection[] = [];
  q.value.forEach((row) => {
    const comp = row.get(Terrain);
    const handle = comp.asset as unknown as AssetHandle;
    const revRes = registry.revision(handle);
    if (!revRes.ok) return;
    const asset = readAssetSnapshot<TerrainAsset>(registry, handle);
    if (asset === undefined || asset.kind !== 'terrain') return;
    const translation = readEntityTranslation(world, row.entity);
    const atlas = terrainHeightAtlas(asset);
    const width = (asset.subsectionVertices - 1) * asset.spacing;
    for (let i = 0; i < asset.sections.length; i++) {
      const section = asset.sections[i];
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

interface TrackedTerrainMesh {
  readonly meshKey: KernelResourceKey;
  readonly materialKey: KernelResourceKey;
  readonly stateKey: string;
}

/**
 * Synchronizes ECS `Terrain` entities as real heightfield meshes on `KernelSceneSource`.
 */
export class EcsTerrainSync {
  private readonly source: KernelSceneSource;
  private readonly meshesByAsset = new Map<number, TrackedTerrainMesh>();
  private readonly activeSyntheticIds = new Set<number>();
  private readonly entitySigs = new Map<number, string>();

  constructor(source: KernelSceneSource) {
    this.source = source;
  }

  private ensureTerrainMesh(
    registry: AssetRegistryLike,
    handle: AssetHandle,
  ): TrackedTerrainMesh | undefined {
    const keyNum = Number(handle);
    const revRes = registry.revision(handle);
    if (!revRes.ok) return undefined;
    const asset = readAssetSnapshot<TerrainAsset>(registry, handle);
    if (asset === undefined || asset.kind !== 'terrain') return undefined;

    const appearance = resolveLayerAppearance(registry, asset);
    const stateKey = `${revRes.value}|${appearance.revKey}`;
    const cached = this.meshesByAsset.get(keyNum);
    if (cached !== undefined && cached.stateKey === stateKey) return cached;

    if (cached !== undefined) {
      this.source.removeMesh(cached.meshKey);
    }
    const materialKey = `ecs:terrain-mat:${keyNum}`;
    const emissive = computeWeightedTerrainEmissive(asset, appearance.emissives);
    const matRes = this.source.ensureMaterial({
      key: materialKey,
      baseColor: [1, 1, 1, 1],
      emissive,
      metallic: 0,
      roughness: 0.85,
      vertexColors: true,
    });
    if (!matRes.ok) return undefined;

    const built = buildTerrainMeshData(asset, appearance.colors);
    const meshKey = `ecs:terrain:${keyNum}:${stateKey}`;
    const res = this.source.ensureMesh({
      key: meshKey,
      vertices: built.vertices,
      indices: built.indices,
      boundsMin: built.boundsMin,
      boundsMax: built.boundsMax,
    });
    if (!res.ok) return undefined;
    const tracked: TrackedTerrainMesh = { meshKey, materialKey, stateKey };
    this.meshesByAsset.set(keyNum, tracked);
    return tracked;
  }

  sync(world: World, upsertOut: KernelStandardRenderObjectInput[], removedOut: number[]): void {
    const registry = getWorldAssetRegistry(world);
    const seen = new Set<number>();
    if (registry !== undefined) {
      const q = world.query({ read: [Terrain] });
      if (q.ok) {
        q.value.forEach((row) => {
          const comp = row.get(Terrain);
          const handle = comp.asset as unknown as AssetHandle;
          const mesh = this.ensureTerrainMesh(registry, handle);
          if (mesh === undefined) return;
          const synthId = TERRAIN_ENTITY_BASE + row.entity;
          seen.add(synthId);
          const [tx, ty, tz] = readEntityTranslation(world, row.entity);
          const shadowRes = world.get(row.entity, ShadowParticipation);
          const castShadow = shadowRes.ok ? shadowRes.value.cast !== false : true;
          const receiveShadow = shadowRes.ok ? shadowRes.value.receive !== false : true;
          const sig = `${mesh.meshKey}|${mesh.materialKey}|${tx},${ty},${tz}|${castShadow}|${receiveShadow}`;
          if (this.entitySigs.get(synthId) === sig) return;
          this.entitySigs.set(synthId, sig);
          this.activeSyntheticIds.add(synthId);
          upsertOut.push({
            entityId: synthId,
            meshKey: mesh.meshKey,
            materialKey: mesh.materialKey,
            worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]),
            layerMask: 1,
            castShadow,
            receiveShadow,
          });
        });
      }
    }
    for (const prevId of this.activeSyntheticIds) {
      if (!seen.has(prevId)) {
        removedOut.push(prevId);
        this.activeSyntheticIds.delete(prevId);
        this.entitySigs.delete(prevId);
      }
    }
  }

  clear(): void {
    this.meshesByAsset.clear();
    this.activeSyntheticIds.clear();
    this.entitySigs.clear();
  }
}
