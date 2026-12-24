import { readFileSync } from 'node:fs';
import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import {
  type KernelSceneSource,
  type KernelStandardMeshInput,
  type KernelStandardRenderObjectInput,
  ok,
} from '@forgeax/engine-render-kernel';
import {
  GlobalTransform,
  Transform,
  WaterBodyInstance,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import type { WaterBodyAsset, WaterZoneAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { buildWaterBodyGeometry } from '../../body-geometry.js';
import { cookWaterAsset } from '../../index.js';
import {
  buildSubdividedOceanGridMesh,
  computeWaterBodyRenderPriority,
} from '../water-overlap-clip.js';
import { EcsWaterSync } from '../water-surface-sync.js';
import { createWaterAssetRegistry } from './water-registry.fixture.js';

function makePoint(inputKey: number, x: number, z: number, widthM = 4) {
  return {
    inputKey,
    positionM: [x, 0, z] as const,
    arriveTangentM: [4, 0, 0] as const,
    leaveTangentM: [4, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM,
    depthM: 2,
    velocityMPerSec: 1,
    audioIntensity: 0,
  };
}

function assertAllTrianglesUpwardCcw(mesh: {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
}): { readonly totalAreaXZ: number; readonly triangleCount: number } {
  let totalAreaXZ = 0;
  const triCount = Math.floor(mesh.indices.length / 3);
  expect(triCount).toBeGreaterThan(0);
  for (let t = 0; t < triCount; t++) {
    const i0 = (mesh.indices[t * 3] ?? 0) * 12;
    const i1 = (mesh.indices[t * 3 + 1] ?? 0) * 12;
    const i2 = (mesh.indices[t * 3 + 2] ?? 0) * 12;
    const ax = mesh.vertices[i0] ?? 0;
    const az = mesh.vertices[i0 + 2] ?? 0;
    const bx = mesh.vertices[i1] ?? 0;
    const bz = mesh.vertices[i1 + 2] ?? 0;
    const cx = mesh.vertices[i2] ?? 0;
    const cz = mesh.vertices[i2 + 2] ?? 0;
    const yCross = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    expect(yCross).toBeGreaterThan(0);
    totalAreaXZ += 0.5 * yCross;
  }
  return { totalAreaXZ, triangleCount: triCount };
}

function pointInMeshXZ(
  mesh: { readonly vertices: Float32Array; readonly indices: Uint32Array },
  px: number,
  pz: number,
): boolean {
  const triCount = Math.floor(mesh.indices.length / 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = (mesh.indices[t * 3] ?? 0) * 12;
    const i1 = (mesh.indices[t * 3 + 1] ?? 0) * 12;
    const i2 = (mesh.indices[t * 3 + 2] ?? 0) * 12;
    const ax = mesh.vertices[i0] ?? 0;
    const az = mesh.vertices[i0 + 2] ?? 0;
    const bx = mesh.vertices[i1] ?? 0;
    const bz = mesh.vertices[i1 + 2] ?? 0;
    const cx = mesh.vertices[i2] ?? 0;
    const cz = mesh.vertices[i2 + 2] ?? 0;
    const d1 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz);
    const d2 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz);
    const d3 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
    const hasNeg = d1 < -1e-5 || d2 < -1e-5 || d3 < -1e-5;
    const hasPos = d1 > 1e-5 || d2 > 1e-5 || d3 > 1e-5;
    if (!(hasNeg && hasPos)) return true;
  }
  return false;
}

function makeRecordingSource() {
  const meshes = new Map<string | number, KernelStandardMeshInput>();
  const ensureMeshCalls: (string | number)[] = [];
  const upserts = new Map<number, KernelStandardRenderObjectInput>();
  const source = {
    namespace: 'water-overlap-test',
    hasMesh: (k: string | number) => meshes.has(k),
    ensureMesh: (input: KernelStandardMeshInput) => {
      ensureMeshCalls.push(input.key);
      meshes.set(input.key, input);
      return ok(1 as never);
    },
    removeMesh: (k: string | number) => {
      meshes.delete(k);
    },
    hasMaterial: () => false,
    ensureMaterial: () => ok(1 as never),
    removeMaterial: () => {},
    ensureTexture: () => ok(1 as never),
    syncIncremental: (input: {
      readonly upserts?: readonly KernelStandardRenderObjectInput[];
      readonly removed?: readonly number[];
    }) => {
      for (const u of input.upserts ?? []) upserts.set(u.entityId, u);
      for (const r of input.removed ?? []) upserts.delete(r);
      return ok({
        upserted: input.upserts?.length ?? 0,
        removed: input.removed?.length ?? 0,
        dirtyTransforms: 0,
      });
    },
    dispose: () => {},
  } as unknown as KernelSceneSource;
  return { source, meshes, ensureMeshCalls, upserts };
}

describe('Water overlap clipping, subdivided ocean grid, and river capillary ripples', () => {
  it('ranks water bodies by explicit overlapPriority first, then river > lake > custom > ocean', () => {
    const base = {
      kind: 'water-body' as const,
      zoneGuid: '019a0000-0000-7000-8000-000000000101',
      spline: { closed: true, points: [] },
      baseHeightM: 0,
      maxWaveHeightM: 0,
      surfaceMaterialGuid: '019a0000-0000-7000-8000-000000000102',
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: { type: 'none' as const, enabled: false },
    };
    const ocean = { ...base, type: 'ocean' as const, overlapPriority: 0 };
    const custom = { ...base, type: 'custom' as const, overlapPriority: 0 };
    const lake = { ...base, type: 'lake' as const, overlapPriority: 0 };
    const river = { ...base, type: 'river' as const, overlapPriority: 0 };
    const highOcean = { ...base, type: 'ocean' as const, overlapPriority: 1 };

    expect(computeWaterBodyRenderPriority(river)).toBeGreaterThan(
      computeWaterBodyRenderPriority(lake),
    );
    expect(computeWaterBodyRenderPriority(lake)).toBeGreaterThan(
      computeWaterBodyRenderPriority(custom),
    );
    expect(computeWaterBodyRenderPriority(custom)).toBeGreaterThan(
      computeWaterBodyRenderPriority(ocean),
    );
    expect(computeWaterBodyRenderPriority(highOcean)).toBeGreaterThan(
      computeWaterBodyRenderPriority(river),
    );
  });

  it('builds a subdivided ocean grid mesh with upward +Y CCW winding and exact area', () => {
    const mesh = buildSubdividedOceanGridMesh(0, 0, 120, 120, 0);
    const { totalAreaXZ, triangleCount } = assertAllTrianglesUpwardCcw(mesh);
    expect(triangleCount).toBeGreaterThan(200);
    expect(totalAreaXZ).toBeCloseTo(120 * 120, 1);
    expect(pointInMeshXZ(mesh, 0, 0)).toBe(true);
    expect(pointInMeshXZ(mesh, 40, 0)).toBe(true);
  });

  it('subtracts higher-priority river & lake footprints from overlapping ocean and caches on steady frames', () => {
    const assets = createWaterAssetRegistry();
    const world = new World({ assets });
    for (const c of [Transform, GlobalTransform, WaterZoneInstance, WaterBodyInstance]) {
      world.components.register(c);
    }

    const zoneGuid = '019a0000-0000-7000-8000-000000000201';
    const matGuid = '019a0000-0000-7000-8000-000000000202';
    const lakeMeshGuid = '019a0000-0000-7000-8000-000000000203';
    const riverMeshGuid = '019a0000-0000-7000-8000-000000000204';

    const zoneAsset: WaterZoneAsset = {
      kind: 'water-zone',
      extentM: { spanXM: 120, spanZM: 120 },
      tileSizeM: 16,
      tessellationFactor: 4,
      lodScale: 1,
      waterInfo: {
        resolution: { widthPx: 128, heightPx: 128 },
        format: 'rgba16f',
        blurRadius: 0,
        localTessellation: false,
      },
    };
    const zoneHandle = assets.create(zoneAsset as never).unwrap();
    world.spawn({ component: WaterZoneInstance, data: { zone: zoneHandle } }).unwrap();

    const oceanBase: WaterBodyAsset = {
      kind: 'water-body',
      type: 'ocean',
      zoneGuid,
      oceanExtentM: [120, 120],
      oceanCenterM: [0, 0],
      spline: {
        closed: true,
        points: [
          makePoint(0, -1, -1),
          makePoint(1, 1, -1),
          makePoint(2, 1, 1),
          makePoint(3, -1, 1),
        ],
      },
      queryFootprint: [
        [-60, -60],
        [60, -60],
        [60, 60],
        [-60, 60],
      ],
      baseHeightM: 0,
      overlapPriority: 0,
      maxWaveHeightM: 0.3,
      surfaceMaterialGuid: matGuid,
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: { type: 'none', enabled: false },
    };

    const lakeCooked = cookWaterAsset({
      kind: 'water-body',
      type: 'lake',
      zoneGuid,
      spline: {
        closed: true,
        points: [
          makePoint(0, -12, -12),
          makePoint(1, 12, -12),
          makePoint(2, 12, 12),
          makePoint(3, -12, 12),
        ],
      },
      baseHeightM: 0,
      overlapPriority: 0,
      maxWaveHeightM: 0.15,
      surfaceMaterialGuid: matGuid,
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: { type: 'none', enabled: false },
      queryFootprint: [
        [-12, -12],
        [12, -12],
        [12, 12],
        [-12, 12],
      ],
    }).unwrap();
    const lakeAsset: WaterBodyAsset = { ...lakeCooked, visibleMeshGuid: lakeMeshGuid };
    const lakeGeo = buildWaterBodyGeometry(lakeCooked).unwrap();
    if (!lakeGeo.visibleMesh) throw new Error('expected cooked lake visibleMesh');
    const lakeMeshHandle = assets.create(lakeGeo.visibleMesh).unwrap();
    bindReceivedAsset(assets, lakeMeshHandle, lakeMeshGuid, 'mesh');

    const riverCooked = cookWaterAsset({
      kind: 'water-body',
      type: 'river',
      zoneGuid,
      spline: {
        closed: false,
        points: [
          { ...makePoint(0, -4, -30, 8), arriveTangentM: [0, 0, 10], leaveTangentM: [0, 0, 10] },
          { ...makePoint(1, -4, 30, 8), arriveTangentM: [0, 0, 10], leaveTangentM: [0, 0, 10] },
        ],
      },
      baseHeightM: 0,
      overlapPriority: 0,
      maxWaveHeightM: 0,
      surfaceMaterialGuid: matGuid,
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: { type: 'none', enabled: false },
      queryFootprint: [
        [-8, -30],
        [0, -30],
        [0, 30],
        [-8, 30],
      ],
    }).unwrap();
    const riverAsset: WaterBodyAsset = {
      ...riverCooked,
      riverSegmentMeshGuids: [riverMeshGuid],
    };
    const riverGeo = buildWaterBodyGeometry(riverCooked).unwrap();
    const riverSeg = riverGeo.riverSegments[0]?.visibleMesh;
    if (!riverSeg) throw new Error('expected cooked river segment visibleMesh');
    const riverMeshHandle = assets.create(riverSeg).unwrap();
    bindReceivedAsset(assets, riverMeshHandle, riverMeshGuid, 'mesh');

    const oceanHandle = assets.create(oceanBase as never).unwrap();
    const lakeHandle = assets.create(lakeAsset as never).unwrap();
    const riverHandle = assets.create(riverAsset as never).unwrap();

    const oceanEnt = world
      .spawn(
        { component: Transform, data: {} },
        { component: WaterBodyInstance, data: { body: oceanHandle } },
      )
      .unwrap();
    const lakeEnt = world
      .spawn(
        { component: Transform, data: {} },
        { component: WaterBodyInstance, data: { body: lakeHandle } },
      )
      .unwrap();
    const riverEnt = world
      .spawn(
        { component: Transform, data: {} },
        { component: WaterBodyInstance, data: { body: riverHandle } },
      )
      .unwrap();

    const rec = makeRecordingSource();
    const sync = new EcsWaterSync(rec.source, { supportsScene4Bgl: false });
    const upserts: KernelStandardRenderObjectInput[] = [];
    const removed: number[] = [];
    sync.sync(world, 0.016, upserts, removed);

    expect(upserts.length).toBe(3);
    const findMesh = (entity: number) => {
      const upsert = upserts.find((u) => String(u.materialKey).endsWith(`:${entity}`));
      expect(upsert).toBeDefined();
      const mesh = upsert ? rec.meshes.get(upsert.meshKey) : undefined;
      expect(mesh).toBeDefined();
      return mesh as KernelStandardMeshInput;
    };

    const oceanMesh = findMesh(Number(oceanEnt));
    const lakeMesh = findMesh(Number(lakeEnt));
    const riverMesh = findMesh(Number(riverEnt));

    assertAllTrianglesUpwardCcw(oceanMesh);
    assertAllTrianglesUpwardCcw(lakeMesh);
    assertAllTrianglesUpwardCcw(riverMesh);

    // Ocean must be cut out inside BOTH lake (6, 0) and river (-4, 22), while remaining outside (40, 0).
    expect(pointInMeshXZ(oceanMesh, 6, 0)).toBe(false);
    expect(pointInMeshXZ(oceanMesh, -4, 22)).toBe(false);
    expect(pointInMeshXZ(oceanMesh, 40, 0)).toBe(true);

    // Lake (priority 2) must be cut out inside higher-priority river (-4, 0), while remaining at (6, 0).
    expect(pointInMeshXZ(lakeMesh, -4, 0)).toBe(false);
    expect(pointInMeshXZ(lakeMesh, 6, 0)).toBe(true);

    // River (priority 3) remains intact everywhere along its channel.
    expect(pointInMeshXZ(riverMesh, -4, 0)).toBe(true);
    expect(pointInMeshXZ(riverMesh, -4, 22)).toBe(true);

    // Steady frame must hit overlapSignature cache with zero re-clipping / ensureMesh churn.
    const callsAfterFirst = rec.ensureMeshCalls.length;
    upserts.length = 0;
    removed.length = 0;
    sync.sync(world, 0.032, upserts, removed);
    expect(rec.ensureMeshCalls.length).toBe(callsAfterFirst);

    sync.clear();
    assets.dispose();
  });

  it('keeps flow-advected capillary normal ripples active on river materials even when wpoWaveScale is 0', () => {
    const fsSurfaceWgsl = readFileSync(
      new URL(
        '../../../../shader/src/render-assets/ecs/water-slw/fs-surface.wgsl',
        import.meta.url,
      ),
      'utf8',
    );
    const normalModLine = fsSurfaceWgsl
      .split('\n')
      .find((line) => line.includes('let _slw_normal_mod'));
    expect(normalModLine).toBeDefined();
    expect(normalModLine).not.toContain('_slw_wave_scale');
  });
});
