// Synchronization of `@forgeax/engine-water` ECS `WaterBodyInstance` + `WaterZoneInstance`
// entities onto `KernelSceneSource` using UE5-aligned Single-Layer Water optics, cooked
// Gerstner `WaveSet` displacement/normals, graded `WaterZone` meshes, and `Terrain` bathymetry.

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import type {
  KernelSceneSource,
  KernelStandardMaterialCustomBinding,
  KernelStandardRenderObjectInput,
  TextureId,
} from '@forgeax/engine-render-kernel';
import {
  GlobalTransform,
  Transform,
  WaterBodyInstance,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import type {
  MaterialAsset,
  WaterBodyAsset,
  WaterVec2,
  WaterZoneAsset,
} from '@forgeax/engine-types';
import { WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M } from '@forgeax/engine-types';
import { Layer } from '../components/layer';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { Visibility, VisibilityStateValue } from '../components/visibility';
import type { WaterFluidBed, WaterFluidField } from '../water/fluid-kernel-feature';
import { writePoseMatrixAt } from './ecs-extract';
import {
  type BakedWaterBathymetry,
  bakeTerrainBathymetryIfNeeded,
  buildDefaultPorousFoamRgba,
  buildDefaultWaterNormalRgba,
  buildGradedOceanGridPositionsAndIndices,
  buildWaterSlw4BglShader,
  ensureWaterTextureRef,
  packWaterSlwUniforms,
  readWaterRegistryAsset,
  resolveBodyCookedWaves,
  resolveWaterRegistryGuid,
  WATER_BATHYMETRY_LAYOUT,
  WATER_DEFAULT_BATHY_TEX_KEY,
  WATER_DEFAULT_FOAM_TEX_KEY,
  WATER_DEFAULT_NORMAL_TEX_KEY,
  WATER_SLW_EXTRA_VEC4_COUNT,
  type WaterRegistryLike,
} from './ecs-water-slw';

const WATER_ENTITY_BASE = 0x3400_0000;
const WATER_SHADER_KEY = 'ecs.water:slw-4bgl';

interface BuiltWaterMesh {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly farBounds: readonly [number, number, number, number];
}

interface TrackedWaterEntry {
  readonly syntheticId: number;
  readonly meshKey: string;
  readonly materialKey: string;
  readonly bathyKey: string;
  readonly assetHandle: number;
  readonly revision: number;
  readonly zoneRevision: number;
  readonly worldMatrix: Float32Array;
  readonly layerMask: number;
  readonly farBounds: readonly [number, number, number, number];
  readonly uniformScratch: Float32Array;
  bathy: BakedWaterBathymetry | undefined;
  /** World Y the bathymetry depths are measured from. */
  bathyLevelY: number;
  /** The bed of the body's Zone capture, which replaces the bake while it is published. */
  capturedBed: WaterFluidBed | undefined;
  zoneGuid: string | undefined;
  /** The waves the body's surface was last drawn with. */
  waves: ReturnType<typeof resolveBodyCookedWaves>['waves'];
}

function packInterleavedWaterVertices(
  positions: Float32Array,
  normals: Float32Array,
  uvs: Float32Array,
): Float32Array {
  const count = Math.floor(positions.length / 3);
  const vertices = new Float32Array(count * 12);
  for (let i = 0; i < count; i++) {
    const o = i * 12;
    vertices[o] = positions[i * 3] ?? 0;
    vertices[o + 1] = positions[i * 3 + 1] ?? 0;
    vertices[o + 2] = positions[i * 3 + 2] ?? 0;
    vertices[o + 3] = normals[i * 3] ?? 0;
    vertices[o + 4] = normals[i * 3 + 1] ?? 1;
    vertices[o + 5] = normals[i * 3 + 2] ?? 0;
    vertices[o + 6] = uvs[i * 2] ?? 0;
    vertices[o + 7] = uvs[i * 2 + 1] ?? 0;
    vertices[o + 8] = 1;
    vertices[o + 9] = 0;
    vertices[o + 10] = 0;
    vertices[o + 11] = 1;
  }
  return vertices;
}

function getWorldAssetRegistry(world: World): WaterRegistryLike | undefined {
  const candidate = (world as unknown as { readonly assets?: unknown }).assets;
  if (
    candidate !== undefined &&
    candidate !== null &&
    typeof (candidate as WaterRegistryLike).snapshot === 'function'
  ) {
    return candidate as WaterRegistryLike;
  }
  return undefined;
}

function buildRiverRibbonMesh(asset: WaterBodyAsset): BuiltWaterMesh | undefined {
  const pts = asset.spline.points;
  if (pts.length < 2) return undefined;
  const baseY = asset.baseHeightM + (asset.heightOffsetM ?? 0);
  const rings: { x: number; y: number; z: number; rx: number; rz: number; halfW: number }[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    if (p === undefined || prev === undefined || next === undefined) continue;
    let tx = next.positionM[0] - prev.positionM[0];
    let tz = next.positionM[2] - prev.positionM[2];
    const len = Math.hypot(tx, tz);
    if (len > 1e-4) {
      tx /= len;
      tz /= len;
    } else {
      tx = 1;
      tz = 0;
    }
    rings.push({
      x: p.positionM[0],
      y: p.positionM[1] + baseY,
      z: p.positionM[2],
      rx: -tz,
      rz: tx,
      halfW: Math.max(0.5, p.widthM * 0.5),
    });
  }
  const cols = 8;
  const rows = rings.length;
  const count = rows * cols;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const indices = new Uint32Array((rows - 1) * (cols - 1) * 6);
  for (let r = 0; r < rows; r++) {
    const ring = rings[r];
    if (ring === undefined) continue;
    const v = rows > 1 ? r / (rows - 1) : 0;
    for (let c = 0; c < cols; c++) {
      const t = c / (cols - 1);
      const side = (t * 2 - 1) * ring.halfW;
      const i = r * cols + c;
      positions[i * 3] = ring.x + ring.rx * side;
      positions[i * 3 + 1] = ring.y;
      positions[i * 3 + 2] = ring.z + ring.rz * side;
      normals[i * 3 + 1] = 1;
      uvs[i * 2] = t;
      uvs[i * 2 + 1] = v;
    }
  }
  let idx = 0;
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      const b = a + 1;
      const cc = a + cols;
      const d = cc + 1;
      indices[idx++] = a;
      indices[idx++] = cc;
      indices[idx++] = b;
      indices[idx++] = b;
      indices[idx++] = cc;
      indices[idx++] = d;
    }
  }
  return {
    vertices: packInterleavedWaterVertices(positions, normals, uvs),
    indices,
    farBounds: [0, 0, 0, 0],
  };
}

function buildPolygonFanMesh(ring: readonly WaterVec2[], y: number): BuiltWaterMesh | undefined {
  if (ring.length < 3) return undefined;
  let cx = 0;
  let cz = 0;
  for (const pt of ring) {
    cx += pt[0];
    cz += pt[1];
  }
  cx /= ring.length;
  cz /= ring.length;
  const n = ring.length;
  const levels = 8;
  const count = 1 + n * levels;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  positions[0] = cx;
  positions[1] = y;
  positions[2] = cz;
  normals[1] = 1;
  uvs[0] = 0.5;
  uvs[1] = 0.5;
  for (let lv = 1; lv <= levels; lv++) {
    const f = lv / levels;
    for (let i = 0; i < n; i++) {
      const pt = ring[i];
      if (pt === undefined) continue;
      const vi = 1 + (lv - 1) * n + i;
      positions[vi * 3] = cx + (pt[0] - cx) * f;
      positions[vi * 3 + 1] = y;
      positions[vi * 3 + 2] = cz + (pt[1] - cz) * f;
      normals[vi * 3 + 1] = 1;
      uvs[vi * 2] = 0.5 + 0.5 * f * Math.cos((i / n) * Math.PI * 2);
      uvs[vi * 2 + 1] = 0.5 + 0.5 * f * Math.sin((i / n) * Math.PI * 2);
    }
  }
  const triCount = n + (levels - 1) * n * 2;
  const indices = new Uint32Array(triCount * 3);
  let idx = 0;
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    indices[idx++] = 0;
    indices[idx++] = 1 + next;
    indices[idx++] = 1 + i;
  }
  for (let lv = 1; lv < levels; lv++) {
    const innerBase = 1 + (lv - 1) * n;
    const outerBase = 1 + lv * n;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const a = innerBase + i;
      const b = innerBase + next;
      const c = outerBase + i;
      const d = outerBase + next;
      indices[idx++] = a;
      indices[idx++] = b;
      indices[idx++] = d;
      indices[idx++] = a;
      indices[idx++] = d;
      indices[idx++] = c;
    }
  }
  return {
    vertices: packInterleavedWaterVertices(positions, normals, uvs),
    indices,
    farBounds: [0, 0, 0, 0],
  };
}

function buildCustomDescriptorMesh(asset: WaterBodyAsset): BuiltWaterMesh | undefined {
  const desc = asset.geometrySnapshot?.collisionDescriptor;
  if (desc === null || desc === undefined || desc.version !== 1 || desc.customMesh === undefined) {
    return undefined;
  }
  const verts = desc.customMesh.vertices;
  const inds = desc.customMesh.indices;
  const vCount = Math.floor(verts.length / 3);
  if (vCount < 3 || inds.length < 3) return undefined;
  const positions = new Float32Array(vCount * 3);
  const normals = new Float32Array(vCount * 3);
  const uvs = new Float32Array(vCount * 2);
  for (let i = 0; i < vCount; i++) {
    const x = verts[i * 3] ?? 0;
    const y = verts[i * 3 + 1] ?? 0;
    const z = verts[i * 3 + 2] ?? 0;
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;
    normals[i * 3 + 1] = 1;
    uvs[i * 2] = x * 0.05;
    uvs[i * 2 + 1] = z * 0.05;
  }
  return {
    vertices: packInterleavedWaterVertices(positions, normals, uvs),
    indices: Uint32Array.from(inds),
    farBounds: [0, 0, 0, 0],
  };
}

function resolveBodyPolygon(asset: WaterBodyAsset): readonly WaterVec2[] | undefined {
  const cooked = asset.geometrySnapshot?.queryFootprint?.outer;
  if (cooked !== undefined && cooked.length >= 3) return cooked;
  if (asset.queryFootprint.length >= 3) return asset.queryFootprint;
  if (asset.spline.points.length >= 3) {
    return asset.spline.points.map((pt) => [pt.positionM[0], pt.positionM[2]] as const);
  }
  return undefined;
}

function resolveZoneExtents(
  world: World,
  registry: WaterRegistryLike,
): {
  readonly innerSpanX: number;
  readonly innerSpanZ: number;
  readonly farSpanX: number;
  readonly farSpanZ: number;
  readonly targetCellM: number;
  readonly revision: number;
} {
  const qRes = world.query({ read: [WaterZoneInstance] });
  if (!qRes.ok) {
    return {
      innerSpanX: 256,
      innerSpanZ: 256,
      farSpanX: 256,
      farSpanZ: 256,
      targetCellM: 2.0,
      revision: 0,
    };
  }
  let innerSpanX = 256;
  let innerSpanZ = 256;
  let farSpanX = 256;
  let farSpanZ = 256;
  let targetCellM = 2.0;
  let revision = 0;
  qRes.value.forEach((row) => {
    const handle = row.get(WaterZoneInstance).zone;
    const revRes = registry.revision(handle);
    if (revRes.ok) revision = (revision * 31 + revRes.value) | 0;
    const zoneAsset = readWaterRegistryAsset<WaterZoneAsset>(registry, handle);
    if (zoneAsset !== undefined) {
      const zx = Math.min(32768, Math.max(16, zoneAsset.extentM.spanXM));
      const zz = Math.min(32768, Math.max(16, zoneAsset.extentM.spanZM));
      innerSpanX = Math.max(innerSpanX, zx);
      innerSpanZ = Math.max(innerSpanZ, zz);
      const fx =
        zoneAsset.farExtentM !== undefined
          ? Math.min(131072, Math.max(zx, zoneAsset.farExtentM.spanXM))
          : zx;
      const fz =
        zoneAsset.farExtentM !== undefined
          ? Math.min(131072, Math.max(zz, zoneAsset.farExtentM.spanZM))
          : zz;
      farSpanX = Math.max(farSpanX, fx);
      farSpanZ = Math.max(farSpanZ, fz);
      const tileM = Math.max(1, zoneAsset.tileSizeM || 16);
      const tess = Math.max(1, zoneAsset.tessellationFactor || 8);
      const lodScale = Math.max(0.25, zoneAsset.lodScale || 1);
      targetCellM = Math.min(targetCellM, Math.max(0.5, (tileM / tess) * lodScale));
    }
  });
  return { innerSpanX, innerSpanZ, farSpanX, farSpanZ, targetCellM, revision };
}

function buildWaterBodyMesh(
  asset: WaterBodyAsset,
  zone: ReturnType<typeof resolveZoneExtents>,
): BuiltWaterMesh {
  const y = asset.baseHeightM + (asset.heightOffsetM ?? 0);
  if (asset.type === 'river') {
    const river = buildRiverRibbonMesh(asset);
    if (river !== undefined) return river;
  }
  if (asset.type === 'custom') {
    const custom = buildCustomDescriptorMesh(asset);
    if (custom !== undefined) return custom;
  }
  if (asset.type === 'ocean') {
    const inX = Math.max(16, Math.min(16384, asset.oceanExtentM?.[0] ?? zone.innerSpanX));
    const inZ = Math.max(16, Math.min(16384, asset.oceanExtentM?.[1] ?? zone.innerSpanZ));
    const outX = Math.max(inX, zone.farSpanX);
    const outZ = Math.max(inZ, zone.farSpanZ);
    const cx = asset.oceanCenterM?.[0] ?? 0;
    const cz = asset.oceanCenterM?.[1] ?? 0;
    const desiredInnerCells = Math.ceil(Math.max(inX, inZ) / Math.max(0.5, zone.targetCellM));
    const segs = Math.max(96, Math.min(256, Math.ceil(desiredInnerCells / 0.75)));
    const grid = buildGradedOceanGridPositionsAndIndices(cx, cz, inX, inZ, outX, outZ, y, segs);
    return {
      vertices: packInterleavedWaterVertices(grid.positions, grid.normals, grid.uvs),
      indices: grid.indices,
      farBounds:
        outX > inX + 1 || outZ > inZ + 1
          ? [inX * 0.5, inZ * 0.5, outX * 0.5, outZ * 0.5]
          : [0, 0, 0, 0],
    };
  }
  const poly = resolveBodyPolygon(asset);
  if (poly !== undefined) {
    const fan = buildPolygonFanMesh(poly, y);
    if (fan !== undefined) return fan;
  }
  const fallback = buildGradedOceanGridPositionsAndIndices(0, 0, 24, 24, 24, 24, y, 24);
  return {
    vertices: packInterleavedWaterVertices(fallback.positions, fallback.normals, fallback.uvs),
    indices: fallback.indices,
    farBounds: [0, 0, 0, 0],
  };
}

function matricesEqual(a: Float32Array, b: Float32Array): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 1e-6) return false;
  }
  return true;
}

/** The name a material value carries when it is a render feature texture source. */
function featureTextureName(value: unknown): string | undefined {
  const source = (value as { readonly source?: unknown } | null | undefined)?.source as
    | { readonly source?: unknown; readonly name?: unknown; readonly owner?: unknown }
    | undefined;
  if (source?.source !== 'feature') return undefined;
  const name = source.name ?? source.owner;
  return typeof name === 'string' ? name : undefined;
}

type FieldTexture = { readonly texture: TextureId } | undefined;

/** Bindings 7..11 of the water surface: bed, fluid field, ocean field, its foam and its detail. */
function waterSurfaceBindings(
  entry: TrackedWaterEntry,
  fluid: FieldTexture,
  oceanField: FieldTexture,
  oceanFoam: FieldTexture,
  oceanDetail: FieldTexture,
): readonly KernelStandardMaterialCustomBinding[] {
  return [
    entry.capturedBed === undefined
      ? {
          binding: 7,
          kind: 'texture',
          textureKey: entry.bathy?.textureKey ?? WATER_DEFAULT_BATHY_TEX_KEY,
        }
      : { binding: 7, kind: 'texture', textureId: entry.capturedBed.texture },
    fluid === undefined
      ? { binding: 8, kind: 'texture', textureKey: WATER_DEFAULT_NORMAL_TEX_KEY }
      : { binding: 8, kind: 'texture', textureId: fluid.texture },
    oceanField === undefined
      ? { binding: 9, kind: 'texture', textureKey: WATER_DEFAULT_NORMAL_TEX_KEY }
      : { binding: 9, kind: 'texture', textureId: oceanField.texture },
    oceanFoam === undefined
      ? { binding: 10, kind: 'texture', textureKey: WATER_DEFAULT_NORMAL_TEX_KEY }
      : { binding: 10, kind: 'texture', textureId: oceanFoam.texture },
    oceanDetail === undefined
      ? { binding: 11, kind: 'texture', textureKey: WATER_DEFAULT_NORMAL_TEX_KEY }
      : { binding: 11, kind: 'texture', textureId: oceanDetail.texture },
  ];
}

export class EcsWaterSync {
  private readonly source: KernelSceneSource;
  private readonly tracked = new Map<number, TrackedWaterEntry>();
  private readonly uploadedTexRevs = new Map<number, number>();
  private shaderRegistered = false;
  /** The fluid simulation field of a water body entity, when one is running. */
  fluidField: ((bodyEntity: number) => WaterFluidField | undefined) | undefined;
  /** The bed of a Zone's published WaterInfo capture. */
  zoneBed: ((zoneGuid: string) => WaterFluidBed | undefined) | undefined;
  /** The World ocean patch field published under a feature texture name, when it is current. */
  oceanField:
    | ((name: string) =>
        | {
            readonly texture: TextureId;
            readonly domainLengthM: number;
            readonly originXZ?: readonly [number, number] | undefined;
          }
        | undefined)
    | undefined;

  constructor(source: KernelSceneSource) {
    this.source = source;
  }

  /** The waves a water body entity's surface was last drawn with. */
  bodyWaves(bodyEntity: number): TrackedWaterEntry['waves'] | undefined {
    return this.tracked.get(bodyEntity)?.waves;
  }

  /**
   * The bed under a water body entity: the bed of its Zone's WaterInfo capture, or its baked
   * terrain bathymetry and the level that is measured from.
   */
  bathymetry(
    bodyEntity: number,
  ):
    | { readonly captured: WaterFluidBed }
    | { readonly bathy: BakedWaterBathymetry; readonly levelY: number }
    | undefined {
    const entry = this.tracked.get(bodyEntity);
    // Asked now, not remembered: the capture may have been published or retired since the
    // surface last looked, and the surface drops its bake in the frame it switches.
    const captured = entry?.zoneGuid === undefined ? undefined : this.zoneBed?.(entry.zoneGuid);
    if (captured !== undefined) return { captured };
    return entry?.bathy === undefined
      ? undefined
      : { bathy: entry.bathy, levelY: entry.bathyLevelY };
  }

  get hasActiveWater(): boolean {
    return this.tracked.size > 0;
  }

  private ensureShaderAndDefaults(): boolean {
    if (this.shaderRegistered) return true;
    const foamOk = this.source.ensureTexture({
      key: WATER_DEFAULT_FOAM_TEX_KEY,
      width: 64,
      height: 64,
      data: buildDefaultPorousFoamRgba(64),
      srgb: false,
    }).ok;
    const normOk = this.source.ensureTexture({
      key: WATER_DEFAULT_NORMAL_TEX_KEY,
      width: 64,
      height: 64,
      data: buildDefaultWaterNormalRgba(64),
      srgb: false,
    }).ok;
    const bathyOk = this.source.ensureTexture({
      key: WATER_DEFAULT_BATHY_TEX_KEY,
      width: 1,
      height: 1,
      data: new Uint8Array([128, 128, 0, 255]),
      srgb: false,
    }).ok;
    if (!foamOk || !normOk || !bathyOk) return false;

    const reg = this.source.registerCustomShader(WATER_SHADER_KEY, buildWaterSlw4BglShader(), {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      blendMode: 'alpha',
      customMaterialLayout: WATER_BATHYMETRY_LAYOUT,
    });
    if (!reg.ok) return false;
    this.shaderRegistered = true;
    return true;
  }

  private resolveSurfaceMaterialAsset(
    world: World,
    registry: WaterRegistryLike,
    asset: WaterBodyAsset,
  ): MaterialAsset | undefined {
    if (!asset.surfaceMaterialGuid) return undefined;
    // A published registry answers by GUID itself; the game's own registry holds loaded
    // content under its runtime reference.
    const owner = (world as { readonly assets?: Parameters<typeof runtimeAssetReference>[0] })
      .assets;
    const resolveGuid = (guid: string) =>
      resolveWaterRegistryGuid(registry, guid) ??
      (owner === undefined ? undefined : runtimeAssetReference(owner, guid));
    const leafHandle = resolveGuid(asset.surfaceMaterialGuid);
    if (leafHandle === undefined) return undefined;
    const chain: MaterialAsset[] = [];
    const visited = new Set<number>();
    let cursorHandle: number | undefined = Number(leafHandle);
    while (cursorHandle !== undefined && !visited.has(cursorHandle) && chain.length < 16) {
      visited.add(cursorHandle);
      const mat = readWaterRegistryAsset<MaterialAsset>(registry, cursorHandle as never);
      if (mat === undefined || mat.kind !== 'material') break;
      chain.push(mat);
      const parentRef = (mat as { readonly parent?: unknown }).parent;
      if (typeof parentRef === 'string' && parentRef.length > 0) {
        const next = resolveGuid(parentRef);
        cursorHandle = next === undefined ? undefined : Number(next);
      } else if (typeof parentRef === 'number' && parentRef > 0) {
        cursorHandle = parentRef;
      } else {
        cursorHandle = undefined;
      }
    }
    if (chain.length === 0) return undefined;
    if (chain.length === 1) return chain[0];
    // Merge from root ancestor down to leaf child so child overrides parent values.
    const mergedValues: Record<string, NonNullable<MaterialAsset['values']>[string]> = {};
    let mergedSwitches: Record<string, boolean> | undefined;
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
            mergedValues[p.name] = p.default as NonNullable<MaterialAsset['values']>[string];
          }
        }
      }
      if (mat.values !== undefined) {
        for (const [k, val] of Object.entries(mat.values)) {
          if (val !== undefined) mergedValues[k] = val;
        }
      }
      if (mat.staticSwitches !== undefined) {
        mergedSwitches ??= {};
        for (const [k, val] of Object.entries(mat.staticSwitches)) {
          if (val !== undefined) mergedSwitches[k] = val;
        }
      }
    }
    const leaf = chain[0];
    if (leaf === undefined) return undefined;
    return {
      ...leaf,
      values: mergedValues,
      ...(mergedSwitches === undefined ? {} : { staticSwitches: mergedSwitches }),
    };
  }

  /** The ocean patch outputs a surface material names, and how the surface uses them. */
  private resolveOceanFields(matAsset: MaterialAsset | undefined) {
    // A material selects the patch by naming its output as `waterOceanPatchTexture`, which
    // tiles it at the material's own length and raises the surface only when the material's
    // `waterOceanDisplacement` switch is on, or as `waterShallowNormalTexture`, the slot of a
    // field that stays where the patch is in the world.
    const tiledName = featureTextureName(matAsset?.values?.waterOceanPatchTexture);
    const oceanName = tiledName ?? featureTextureName(matAsset?.values?.waterShallowNormalTexture);
    const oceanField = oceanName === undefined ? undefined : this.oceanField?.(oceanName);
    const oceanValues = matAsset?.values ?? {};
    // Foam of the same patch, for a field that has a place in the world.
    const foamName =
      oceanField === undefined || tiledName !== undefined
        ? undefined
        : featureTextureName(oceanValues.waterShallowFoamTexture);
    const oceanFoam = foamName === undefined ? undefined : this.oceanField?.(foamName);
    const ocean =
      oceanField === undefined
        ? undefined
        : {
            tileLengthM:
              tiledName !== undefined && typeof oceanValues.oceanPatchDomainM === 'number'
                ? oceanValues.oceanPatchDomainM
                : oceanField.domainLengthM,
            originXZ: tiledName === undefined ? oceanField.originXZ : undefined,
            foam: oceanFoam !== undefined,
            displaces:
              tiledName === undefined || matAsset?.staticSwitches?.waterOceanDisplacement === true,
            normalStrength:
              typeof oceanValues.oceanPatchNormalStrength === 'number'
                ? oceanValues.oceanPatchNormalStrength
                : 1,
          };
    // A tiled normal detail field beside it, the visual detail of a version 2 patch, for a
    // material whose `waterVisualNormalDetail` switch is on.
    const detailName =
      matAsset?.staticSwitches?.waterVisualNormalDetail === true
        ? featureTextureName(oceanValues.NormalDetailTex)
        : undefined;
    const oceanDetail = detailName === undefined ? undefined : this.oceanField?.(detailName);
    return { ocean, oceanField, oceanFoam, oceanDetail };
  }

  private syncBodyMaterial(
    world: World,
    registry: WaterRegistryLike,
    entry: TrackedWaterEntry,
    asset: WaterBodyAsset,
    elapsedSeconds: number,
    entity: number,
  ): void {
    const matAsset = this.resolveSurfaceMaterialAsset(world, registry, asset);
    const values = matAsset?.values ?? {};
    const foamTexKey =
      ensureWaterTextureRef(this.source, registry, values.waterFoamTexture, this.uploadedTexRevs) ??
      WATER_DEFAULT_FOAM_TEX_KEY;
    const normalTexKey =
      ensureWaterTextureRef(
        this.source,
        registry,
        values.waterNormalTexture,
        this.uploadedTexRevs,
      ) ?? WATER_DEFAULT_NORMAL_TEX_KEY;
    const foamNormalTexKey =
      ensureWaterTextureRef(
        this.source,
        registry,
        values.waterFoamNormalTexture,
        this.uploadedTexRevs,
      ) ?? normalTexKey;

    const waterLevelY =
      asset.baseHeightM + (asset.heightOffsetM ?? 0) + Number(entry.worldMatrix[13] ?? 0);
    const firstDepth = asset.spline.points[0]?.depthM;
    const fixedWaterDepthM =
      firstDepth && firstDepth > 0
        ? firstDepth
        : (asset.fixedWaterDepthM ?? WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M);
    entry.bathyLevelY = waterLevelY;
    // The capture of the body's Zone holds the real ground; the bake is the path without one.
    entry.zoneGuid = asset.zoneGuid;
    entry.capturedBed = asset.zoneGuid === undefined ? undefined : this.zoneBed?.(asset.zoneGuid);
    if (entry.capturedBed === undefined) {
      entry.bathy = bakeTerrainBathymetryIfNeeded(
        world,
        registry,
        this.source,
        entry.bathyKey,
        waterLevelY,
        fixedWaterDepthM,
        entry.bathy,
      );
    } else if (entry.bathy !== undefined) {
      this.source.removeTexture(entry.bathyKey);
      entry.bathy = undefined;
    }
    const waveInfo = resolveBodyCookedWaves(registry, asset);
    entry.waves = waveInfo.waves;
    const fluid = this.fluidField?.(entity);
    const { ocean, oceanField, oceanFoam, oceanDetail } = this.resolveOceanFields(matAsset);
    packWaterSlwUniforms(entry.uniformScratch, {
      fluid,
      ocean,
      oceanDetail:
        oceanDetail === undefined
          ? undefined
          : { tileLengthM: oceanDetail.domainLengthM, normalStrength: 1 },
      elapsedSeconds,
      waterLevelY,
      fixedWaterDepthM,
      waves: waveInfo.waves,
      depthMaskM: waveInfo.depthMaskM,
      matAsset,
      bathy: entry.capturedBed ?? entry.bathy,
      bedLevelOffsetM: entry.capturedBed === undefined ? 0 : waterLevelY - entry.capturedBed.levelY,
      farBounds: entry.farBounds,
    });

    this.source.ensureMaterial({
      key: entry.materialKey,
      baseColor: [1, 1, 1, 1],
      roughness: 0.04,
      metallic: 0.0,
      ior: 1.333,
      transparent: true,
      alphaMode: 'blend',
      queue: 2550,
      doubleSided: true,
      baseColorTextureKey: foamTexKey,
      normalTextureKey: normalTexKey,
      emissiveTextureKey: foamNormalTexKey,
      customShaderKey: WATER_SHADER_KEY,
      extraParams: entry.uniformScratch,
      customBindings: waterSurfaceBindings(entry, fluid, oceanField, oceanFoam, oceanDetail),
    });
  }

  private rebuildWaterBodyMesh(
    prev: TrackedWaterEntry | undefined,
    meshKey: string,
    asset: WaterBodyAsset,
    zone: ReturnType<typeof resolveZoneExtents>,
  ): readonly [number, number, number, number] {
    if (prev !== undefined && prev.meshKey !== meshKey) {
      this.source.removeMesh(prev.meshKey);
    }
    const built = buildWaterBodyMesh(asset, zone);
    this.source.ensureMesh({
      key: meshKey,
      vertices: built.vertices,
      indices: built.indices,
    });
    return built.farBounds;
  }

  private upsertWaterEntity(
    world: World,
    registry: WaterRegistryLike,
    entity: number,
    assetHandle: number,
    revision: number,
    zone: ReturnType<typeof resolveZoneExtents>,
    asset: WaterBodyAsset,
    layerMask: number,
    matScratch: Float32Array,
    elapsedSeconds: number,
    upsertsOut: KernelStandardRenderObjectInput[],
  ): void {
    const prev = this.tracked.get(entity);
    const assetChanged =
      prev === undefined ||
      prev.assetHandle !== assetHandle ||
      prev.revision !== revision ||
      (asset.type === 'ocean' && prev.zoneRevision !== zone.revision);
    const transformChanged =
      prev === undefined ||
      !matricesEqual(prev.worldMatrix, matScratch) ||
      prev.layerMask !== layerMask;

    if (prev !== undefined && !assetChanged && !transformChanged) {
      this.syncBodyMaterial(world, registry, prev, asset, elapsedSeconds, entity);
      return;
    }

    const syntheticId = WATER_ENTITY_BASE + (entity & 0x00ff_ffff);
    const meshKey = `ecs:water-mesh:${entity}:${assetHandle}:${revision}:${zone.revision}`;
    const farBounds = assetChanged
      ? this.rebuildWaterBodyMesh(prev, meshKey, asset, zone)
      : prev.farBounds;
    const worldMatrix = new Float32Array(matScratch);
    const entry: TrackedWaterEntry = {
      syntheticId,
      meshKey,
      materialKey: `ecs:water-mat:${entity}`,
      bathyKey: `ecs.water:bathy:${entity}`,
      assetHandle,
      revision,
      zoneRevision: zone.revision,
      worldMatrix,
      layerMask,
      farBounds,
      uniformScratch: prev?.uniformScratch ?? new Float32Array(WATER_SLW_EXTRA_VEC4_COUNT * 4),
      bathy: prev?.bathy,
      bathyLevelY: prev?.bathyLevelY ?? 0,
      capturedBed: prev?.capturedBed,
      zoneGuid: prev?.zoneGuid,
      waves: prev?.waves ?? [],
    };
    this.tracked.set(entity, entry);
    this.syncBodyMaterial(world, registry, entry, asset, elapsedSeconds, entity);
    upsertsOut.push({
      entityId: syntheticId,
      meshKey,
      materialKey: entry.materialKey,
      worldMatrix,
      visible: true,
      castShadow: false,
      receiveShadow: true,
      frustumCulled: false,
      layerMask,
    });
  }

  sync(
    world: World,
    elapsedSeconds: number,
    upsertsOut: KernelStandardRenderObjectInput[],
    removedOut: number[],
  ): void {
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) {
      this.flushAllRemoved(removedOut);
      return;
    }
    const qRes = world.query({
      read: [WaterBodyInstance, Transform],
      optional: [GlobalTransform, Visibility, Layer, MeshFilter, MeshRenderer],
    });
    if (!qRes.ok) return;

    const zone = resolveZoneExtents(world, registry);
    const liveEntities = new Set<number>();
    const matScratch = new Float32Array(16);

    qRes.value.forEach((row) => {
      const entity = Number(row.entity);
      if (row.get(MeshFilter) !== undefined && row.get(MeshRenderer) !== undefined) {
        return;
      }
      const vis = row.get(Visibility);
      if (vis !== undefined && vis.state === VisibilityStateValue.hidden) return;
      const bodyHandle = row.get(WaterBodyInstance).body;
      const asset = readWaterRegistryAsset<WaterBodyAsset>(registry, bodyHandle);
      if (asset === undefined || asset.renderOptions?.visible === false) return;
      if (!this.ensureShaderAndDefaults()) return;

      liveEntities.add(entity);
      const revRes = registry.revision(bodyHandle);
      const revision = revRes.ok ? revRes.value : 0;
      const layerComp = row.get(Layer);
      const layerMask = layerComp !== undefined ? 1 << ((layerComp.value >>> 0) & 31) : 1;
      writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), matScratch, 0);

      this.upsertWaterEntity(
        world,
        registry,
        entity,
        Number(bodyHandle),
        revision,
        zone,
        asset,
        layerMask,
        matScratch,
        elapsedSeconds,
        upsertsOut,
      );
    });

    for (const [entity, entry] of this.tracked) {
      if (!liveEntities.has(entity)) {
        removedOut.push(entry.syntheticId);
        this.source.removeMesh(entry.meshKey);
        this.source.removeMaterial(entry.materialKey);
        if (entry.bathy !== undefined) this.source.removeTexture(entry.bathyKey);
        this.tracked.delete(entity);
      }
    }
  }

  private flushAllRemoved(removedOut: number[]): void {
    for (const entry of this.tracked.values()) {
      removedOut.push(entry.syntheticId);
      this.source.removeMesh(entry.meshKey);
      this.source.removeMaterial(entry.materialKey);
      if (entry.bathy !== undefined) this.source.removeTexture(entry.bathyKey);
    }
    this.tracked.clear();
  }

  clear(): void {
    this.tracked.clear();
    this.uploadedTexRevs.clear();
    this.shaderRegistered = false;
  }
}
