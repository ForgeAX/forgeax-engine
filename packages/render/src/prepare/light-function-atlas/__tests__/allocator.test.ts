import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialRootAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
  DirectionalLight,
  LightFunction,
  PointLight,
  publishLightFunctionAtlasStats,
  RectAreaLight,
  readLightFunctionAtlasSettings,
  readLightFunctionAtlasStats,
  SpotLight,
  setLightFunctionAtlasSettings,
} from '../../../components';
import { MaterialDomainMismatchError } from '../../../errors/render';
import { extractWorldEnvironment } from '../../../extract/world-environment';
import { Materials } from '../../../materials';
import {
  LIGHT_FUNCTION_INFO_STRIDE_FLOATS,
  packLightFunctionInfoBuffer,
} from '../../../record/light-function-atlas';
import { createWorldInternalView } from '../../../render-system-extract';
import { collectLightFunctionCandidates, LightFunctionAtlasAllocator } from '../allocator';
import type { LightFunctionAtlasCandidate, LightFunctionSnapshot } from '../types';

function makeLfSnapshot(
  materialHandle: number,
  overrides: Partial<LightFunctionSnapshot> = {},
): LightFunctionSnapshot {
  return {
    materialHandle,
    materialInstanceId: overrides.materialInstanceId ?? materialHandle,
    materialGuid: overrides.materialGuid ?? `lf-mat-${materialHandle}`,
    scale: overrides.scale ?? [10, 10, 10],
    fadeDistance: overrides.fadeDistance ?? 1000,
    disabledBrightness: overrides.disabledBrightness ?? 0.5,
    uvMode: overrides.uvMode ?? 'repeat',
    anchor: overrides.anchor ?? [0, 0, 0],
    rollDeg: overrides.rollDeg ?? 0,
    rectConeAngleDeg: overrides.rectConeAngleDeg ?? 0,
  };
}

function makeSpotCandidate(
  entityKey: number,
  position: readonly [number, number, number],
  materialHandle: number,
  overrides: Partial<LightFunctionSnapshot> = {},
): LightFunctionAtlasCandidate {
  return {
    entityKey,
    kind: 'spot',
    position,
    direction: [0, -1, 0],
    cosOuter: Math.cos((45 * Math.PI) / 180),
    lightFunction: makeLfSnapshot(materialHandle, overrides),
  };
}

describe('LightFunctionAtlasAllocator', () => {
  it('returns an empty 0-slot plan when disabled or no candidates exist', () => {
    const allocator = new LightFunctionAtlasAllocator();

    const emptyPlan = allocator.planFrame({
      settings: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
      extendedLightingAvailable: true,
      cameraPosition: [0, 2, 10],
      candidates: [],
    });
    expect(emptyPlan.slotsToBake).toHaveLength(0);
    expect(emptyPlan.lightRecords).toHaveLength(0);
    expect(emptyPlan.primaryDirectionalLfIndex).toBe(0);
    expect(emptyPlan.degraded).toBe(false);
    expect(emptyPlan.stats.atlasMemoryBytes).toBe(0);

    const disabledPlan = allocator.planFrame({
      settings: { ...DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS, enabled: false },
      extendedLightingAvailable: true,
      cameraPosition: [0, 2, 10],
      candidates: [makeSpotCandidate(1, [0, 3, 0], 101)],
    });
    expect(disabledPlan.enabled).toBe(false);
    expect(disabledPlan.slotsToBake).toHaveLength(0);
    expect(disabledPlan.lightRecords).toHaveLength(0);
    expect(disabledPlan.primaryDirectionalLfIndex).toBe(0);
    expect(disabledPlan.fallbackBrightnessByEntity.size).toBe(0);
  });

  it('always assigns slot 0 to the primary directional light regardless of input order', () => {
    const allocator = new LightFunctionAtlasAllocator();
    const plan = allocator.planFrame({
      settings: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
      extendedLightingAvailable: true,
      cameraPosition: [0, 0, 0],
      candidates: [
        makeSpotCandidate(10, [0, 1, 0], 200),
        makeSpotCandidate(11, [0, 0.5, 0], 201),
        {
          entityKey: 1,
          kind: 'directional',
          isPrimaryDirectional: true,
          direction: [0.2, -1, -0.3],
          lightFunction: makeLfSnapshot(100, { scale: [22, 22, 22] }),
        },
      ],
    });

    expect(plan.slotsToBake).toHaveLength(3);
    expect(plan.slotsToBake[0]?.slotIndex).toBe(0);
    expect(plan.slotsToBake[0]?.gridX).toBe(0);
    expect(plan.slotsToBake[0]?.gridY).toBe(0);
    expect(plan.slotsToBake[0]?.materialHandle).toBe(100);
    expect(plan.primaryDirectionalLfIndex).toBe(1);
    expect(plan.lightRecords[0]?.slotIndex).toBe(0);
    // Closer spot (entity 11 at dist 0.5) gets slot 1 before entity 10 (dist 1.0) at slot 2
    expect(plan.slotsToBake[1]?.slotIndex).toBe(1);
    expect(plan.slotsToBake[1]?.materialHandle).toBe(201);
    expect(plan.slotsToBake[2]?.slotIndex).toBe(2);
    expect(plan.slotsToBake[2]?.materialHandle).toBe(200);
    expect(plan.localLfIndexByEntity.get(11)).toBe(2);
    expect(plan.localLfIndexByEntity.get(10)).toBe(3);
  });

  it('deduplicates 6 lights sharing one MIC into 1 slot (15 lights -> 10 unique slots)', () => {
    const allocator = new LightFunctionAtlasAllocator();
    const candidates: LightFunctionAtlasCandidate[] = [
      {
        entityKey: 1,
        kind: 'directional',
        isPrimaryDirectional: true,
        direction: [0, -1, 0],
        lightFunction: makeLfSnapshot(101),
      },
      // 8 distinct local light materials
      ...Array.from({ length: 8 }, (_, i) => makeSpotCandidate(10 + i, [i, 2, 0], 200 + i)),
      // 6 corridor lights sharing ONE MaterialChildAsset (materialInstanceId = 900)
      ...Array.from({ length: 6 }, (_, i) =>
        makeSpotCandidate(100 + i, [i * 1.8 - 4.5, 2.5, 7], 900, { materialInstanceId: 900 }),
      ),
    ];

    const plan = allocator.planFrame({
      settings: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
      extendedLightingAvailable: true,
      cameraPosition: [0, 3, 12],
      candidates,
    });

    expect(plan.stats.activeLights).toBe(15);
    expect(plan.stats.uniqueSlots).toBe(10);
    expect(plan.stats.deduplicatedCount).toBe(5);
    expect(plan.stats.evictedCount).toBe(0);
    expect(plan.stats.atlasResolution).toBe(512);
    expect(plan.stats.atlasMemoryBytes).toBe(512 * 512 * 4);
    expect(plan.slotsToBake).toHaveLength(10);
    expect(plan.lightRecords).toHaveLength(15);

    // All 6 corridor lights share the exact same Atlas slot index & minUv
    const corridorSlotIndices = new Set(
      [100, 101, 102, 103, 104, 105].map((entity) => {
        const lfIndex = plan.localLfIndexByEntity.get(entity);
        expect(lfIndex).toBeGreaterThan(0);
        return plan.lightRecords[(lfIndex as number) - 1]?.slotIndex;
      }),
    );
    expect(corridorSlotIndices.size).toBe(1);
    const sharedAssignment = plan.stats.slotAssignments.find((a) => a.materialInstanceId === 900);
    expect(sharedAssignment?.lightCount).toBe(6);
  });

  it('evicts the most distant unique lights beyond edgeSize^2 and records disabledBrightness', () => {
    const allocator = new LightFunctionAtlasAllocator();
    // edgeSize = 4 => maxSlots = 16 (all physical tiles usable; SSBO index 0 remains sentinel)
    const candidates: LightFunctionAtlasCandidate[] = Array.from({ length: 20 }, (_, i) =>
      makeSpotCandidate(1000 + i, [0, 0, (i + 1) * 2], 500 + i, {
        disabledBrightness: 0.25 + (i % 3) * 0.1,
      }),
    );
    // Add one extra distant light at z=100 sharing material 500 (closest light's MIC):
    // must STILL be admitted via deduplication without evicting anyone!
    candidates.push(makeSpotCandidate(9999, [0, 0, 100], 500, { materialInstanceId: 500 }));

    const plan = allocator.planFrame({
      settings: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
      extendedLightingAvailable: true,
      cameraPosition: [0, 0, 0],
      candidates,
    });

    expect(plan.stats.maxSlots).toBe(16);
    expect(plan.stats.uniqueSlots).toBe(16);
    expect(plan.stats.deduplicatedCount).toBe(1);
    expect(plan.stats.evictedCount).toBe(4);
    expect(plan.slotsToBake).toHaveLength(16);
    expect(plan.lightRecords).toHaveLength(17);

    // Closest 16 entities (1000..1015) + deduplicated entity 9999 admitted
    for (let i = 0; i < 16; i += 1) {
      expect(plan.localLfIndexByEntity.get(1000 + i)).toBeGreaterThan(0);
      expect(plan.fallbackBrightnessByEntity.has(1000 + i)).toBe(false);
    }
    expect(plan.localLfIndexByEntity.get(9999)).toBeGreaterThan(0);

    // Furthest 4 unique entities (1016..1019) evicted to disabledBrightness
    for (let i = 16; i < 20; i += 1) {
      expect(plan.localLfIndexByEntity.has(1000 + i)).toBe(false);
      expect(plan.fallbackBrightnessByEntity.get(1000 + i)).toBeCloseTo(0.25 + (i % 3) * 0.1, 5);
    }
  });

  it('degrades gracefully on <28 sampled-texture devices with one-shot diagnostic and disabledBrightness', () => {
    const allocator = new LightFunctionAtlasAllocator();
    const candidates: LightFunctionAtlasCandidate[] = [
      {
        entityKey: 1,
        kind: 'directional',
        isPrimaryDirectional: true,
        direction: [0, -1, 0],
        lightFunction: makeLfSnapshot(10, { disabledBrightness: 0.45 }),
      },
      makeSpotCandidate(2, [0, 3, 0], 11, { disabledBrightness: 0.3 }),
    ];

    const frame1 = allocator.planFrame({
      settings: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
      extendedLightingAvailable: false,
      cameraPosition: [0, 0, 0],
      candidates,
    });
    expect(frame1.degraded).toBe(true);
    expect(frame1.emitDegradedDiagnostic).toBe(true);
    expect(frame1.slotsToBake).toHaveLength(0);
    expect(frame1.lightRecords).toHaveLength(0);
    expect(frame1.primaryDirectionalLfIndex).toBe(0);
    expect(frame1.primaryFallbackBrightness).toBeCloseTo(0.45, 5);
    expect(frame1.fallbackBrightnessByEntity.get(2)).toBeCloseTo(0.3, 5);
    expect(frame1.stats.degraded).toBe(true);
    expect(frame1.stats.evictedCount).toBe(2);

    // Second frame does not re-emit the one-shot diagnostic
    const frame2 = allocator.planFrame({
      settings: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
      extendedLightingAvailable: false,
      cameraPosition: [0, 0, 0],
      candidates,
    });
    expect(frame2.degraded).toBe(true);
    expect(frame2.emitDegradedDiagnostic).toBe(false);
  });

  it('resets statelessly across frames and computes memory accurately across formats', () => {
    const allocator = new LightFunctionAtlasAllocator();
    const r8Plan = allocator.planFrame({
      settings: {
        ...DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
        format: 'r8unorm',
        edgeSize: 4,
        slotResolution: 128,
      },
      extendedLightingAvailable: true,
      cameraPosition: [0, 0, 0],
      candidates: [makeSpotCandidate(1, [0, 2, 0], 50)],
    });
    expect(r8Plan.formatFlags).toBe(1);
    expect(r8Plan.stats.atlasMemoryBytes).toBe(512 * 512 * 1);

    const hdrPlan = allocator.planFrame({
      settings: {
        ...DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
        format: 'rgba16float',
        edgeSize: 8,
        slotResolution: 256,
      },
      extendedLightingAvailable: true,
      cameraPosition: [0, 0, 0],
      candidates: [makeSpotCandidate(2, [0, 2, 0], 51)],
    });
    expect(hdrPlan.formatFlags).toBe(2);
    expect(hdrPlan.stats.atlasResolution).toBe(2048);
    expect(hdrPlan.stats.atlasMemoryBytes).toBe(2048 * 2048 * 8);
    expect(hdrPlan.localLfIndexByEntity.has(1)).toBe(false);
    expect(hdrPlan.localLfIndexByEntity.get(2)).toBe(1);
  });

  it('encodes exact zero-error /65536 minUv on power-of-two atlases and enforces safe-zone bounds on all valid atlas shapes', () => {
    const allocator = new LightFunctionAtlasAllocator();
    const slotResolutions = [64, 128, 256] as const;

    for (let edgeSize = 2; edgeSize <= 16; edgeSize += 1) {
      const totalSlots = edgeSize * edgeSize;
      const candidates: LightFunctionAtlasCandidate[] = Array.from({ length: totalSlots }, (_, i) =>
        makeSpotCandidate(i + 1, [0, 0, i + 1], 1000 + i),
      );

      for (const slotResolution of slotResolutions) {
        const atlasRes = edgeSize * slotResolution;
        const isPowerOfTwo = (atlasRes & (atlasRes - 1)) === 0;
        const plan = allocator.planFrame({
          settings: {
            ...DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
            edgeSize,
            slotResolution,
          },
          extendedLightingAvailable: true,
          cameraPosition: [0, 0, 0],
          candidates,
        });

        expect(plan.atlasResolution).toBe(atlasRes);
        expect(plan.lightRecords).toHaveLength(totalSlots);
        expect(plan.uvScale).toBeGreaterThan(0);
        if (isPowerOfTwo) {
          expect(plan.uvScale).toBe((slotResolution - 1) / atlasRes);
        }

        const packed = packLightFunctionInfoBuffer(plan.lightRecords);
        const words = new Uint32Array(
          packed.floats.buffer,
          packed.floats.byteOffset,
          packed.byteLength >>> 2,
        );
        const uvScaleF32 = Math.fround(plan.uvScale);

        for (let i = 0; i < totalSlots; i += 1) {
          const rec = plan.lightRecords[i];
          if (rec === undefined) throw new Error(`Missing light record at index ${i}`);
          const gridX = rec.slotIndex % edgeSize;
          const gridY = Math.floor(rec.slotIndex / edgeSize);
          const originX = gridX * slotResolution;
          const originY = gridY * slotResolution;
          const loU = (originX + 0.5) / atlasRes;
          const hiU = (originX + slotResolution - 0.5) / atlasRes;
          const loV = (originY + 0.5) / atlasRes;
          const hiV = (originY + slotResolution - 0.5) / atlasRes;

          const base = (i + 1) * LIGHT_FUNCTION_INFO_STRIDE_FLOATS;
          const packedMinUv = words[base + 2] ?? 0;
          const unpackedU = (packedMinUv & 0xffff) / 65536;
          const unpackedV = ((packedMinUv >>> 16) & 0xffff) / 65536;
          const unpackedUF32 = Math.fround((packedMinUv & 0xffff) * (1 / 65536));
          const unpackedVF32 = Math.fround(((packedMinUv >>> 16) & 0xffff) * (1 / 65536));

          if (isPowerOfTwo) {
            // Strictly zero quantization error on every power-of-two atlas (UE5 parity).
            expect(unpackedU).toBe(loU);
            expect(unpackedUF32).toBe(loU);
            expect(Math.fround(unpackedUF32 + uvScaleF32)).toBe(hiU);
            expect(unpackedV).toBe(loV);
            expect(unpackedVF32).toBe(loV);
            expect(Math.fround(unpackedVF32 + uvScaleF32)).toBe(hiV);
          } else {
            // Strict half-texel safe-zone inequality in both f64 and WGSL f32 for non-pow2 edgeSize.
            expect(unpackedU).toBeGreaterThanOrEqual(loU);
            expect(unpackedU + plan.uvScale).toBeLessThanOrEqual(hiU);
            expect(unpackedUF32).toBeGreaterThanOrEqual(loU);
            expect(Math.fround(unpackedUF32 + uvScaleF32)).toBeLessThanOrEqual(hiU);

            expect(unpackedV).toBeGreaterThanOrEqual(loV);
            expect(unpackedV + plan.uvScale).toBeLessThanOrEqual(hiV);
            expect(unpackedVF32).toBeGreaterThanOrEqual(loV);
            expect(Math.fround(unpackedVF32 + uvScaleF32)).toBeLessThanOrEqual(hiV);
          }
        }
      }
    }
  });
});

describe('LightFunction ECS resources and world environment extraction', () => {
  it('normalizes LightFunctionAtlasSettings and publishes/reads LightFunctionAtlasStats', () => {
    const world = new World();
    expect(readLightFunctionAtlasSettings(world)).toEqual(DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS);

    const updated = setLightFunctionAtlasSettings(world, {
      format: 'rgba16float',
      edgeSize: 99,
      slotResolution: 256,
      debugPreview: true,
      debugPreviewLayout: { sizePx: 240, gridOpacity: 0.3 },
    });
    expect(updated.format).toBe('rgba16float');
    expect(updated.edgeSize).toBe(16);
    expect(updated.slotResolution).toBe(256);
    expect(updated.debugPreview).toBe(true);
    expect(updated.debugPreviewLayout.sizePx).toBe(240);
    expect(updated.debugPreviewLayout.gridOpacity).toBeCloseTo(0.3, 5);

    const stats = {
      ...readLightFunctionAtlasStats(world),
      activeLights: 15,
      uniqueSlots: 10,
      deduplicatedCount: 5,
    };
    publishLightFunctionAtlasStats(world, stats);
    expect(readLightFunctionAtlasStats(world).uniqueSlots).toBe(10);
  });

  it('extracts LightFunction snapshots joined across Directional, Point, Spot, and RectArea lights', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(DirectionalLight).unwrap();
    world.components.register(PointLight).unwrap();
    world.components.register(SpotLight).unwrap();
    world.components.register(RectAreaLight).unwrap();
    world.components.register(LightFunction).unwrap();

    const lfMaterial: MaterialRootAsset = Materials.lightFunction({ module: 'demo::lf_test' });
    const surfaceMaterial: MaterialRootAsset = {
      kind: 'material',
      surface: { model: 'standard', module: 'demo::surf_test' },
      passes: [{ name: 'forward', program: { module: 'demo::surf_test' } }],
    };
    const lfHandle = assets.create(lfMaterial).unwrap() as AssetHandle<'material'>;
    const surfHandle = assets.create(surfaceMaterial).unwrap() as AssetHandle<'material'>;

    world.spawn(
      { component: DirectionalLight, data: { direction: [0, -1, 0], intensity: 2 } },
      {
        component: LightFunction,
        data: {
          material: lfHandle,
          scale: [22, 22, 22],
          fadeDistance: 32,
          disabledBrightness: 0.45,
          anchor: [1, 2, 3],
          uvMode: 0,
        },
      },
    );
    world.spawn(
      { component: Transform, data: { pos: [2, 3, 4] } },
      { component: GlobalTransform, data: {} },
      { component: PointLight, data: { intensity: 5, range: 10 } },
      { component: LightFunction, data: { material: lfHandle, scale: [6, 6, 6], rollDeg: 30 } },
    );
    world.spawn(
      { component: Transform, data: { pos: [-2, 4, 1] } },
      { component: GlobalTransform, data: {} },
      { component: SpotLight, data: { direction: [0, -1, 0], outerConeDeg: 40 } },
      { component: LightFunction, data: { material: lfHandle, uvMode: 1, scale: [4, 4, 4] } },
    );
    world.spawn(
      { component: Transform, data: { pos: [5, 2, 0] } },
      { component: GlobalTransform, data: {} },
      { component: RectAreaLight, data: { width: 2, height: 1, intensity: 4 } },
      {
        component: LightFunction,
        data: { material: lfHandle, rectConeAngleDeg: 45, scale: [3, 3, 3] },
      },
    );
    // Spot with invalid surface material assigned to LightFunction -> ignored with error routed
    const errors: unknown[] = [];
    world.spawn(
      { component: Transform, data: { pos: [0, 5, 0] } },
      { component: GlobalTransform, data: {} },
      { component: SpotLight, data: { direction: [0, -1, 0] } },
      { component: LightFunction, data: { material: surfHandle } },
    );

    const internal = createWorldInternalView(world);
    const extracted = extractWorldEnvironment(
      world,
      { assets: world.assets },
      {
        ...internal,
        _routeError(error, ctx) {
          errors.push(error);
          internal._routeError(error, ctx);
        },
      },
      undefined,
    );

    expect(extracted.lights.directional?.lightFunction?.materialHandle).toBe(Number(lfHandle));
    expect(extracted.lights.directional?.lightFunction?.anchor).toEqual([1, 2, 3]);
    expect(extracted.lights.directional?.lightFunction?.fadeDistance).toBe(32);

    expect(extracted.lights.point[0]?.lightFunction?.rollDeg).toBe(30);
    expect(extracted.lights.point[0]?.axisX).toBeDefined();

    const validSpot = extracted.lights.spot.find((s) => s.lightFunction !== undefined);
    expect(validSpot?.lightFunction?.uvMode).toBe('clamp');
    expect(validSpot?.lightFunction?.scale).toEqual([4, 4, 4]);

    expect(extracted.lights.rect[0]?.lightFunction?.rectConeAngleDeg).toBe(45);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0]).toBeInstanceOf(MaterialDomainMismatchError);
  });
  it('ranks multi-view candidates by min distance across all views and avoids infoBuffer clobber on reuse', () => {
    const allocator = new LightFunctionAtlasAllocator();
    const candidates: LightFunctionAtlasCandidate[] = [
      makeSpotCandidate(10, [-18, 0, 0], 301), // 2m from view A, 38m from view B
      makeSpotCandidate(20, [19, 0, 0], 302), // 39m from view A, 1m from view B (closest overall!)
      makeSpotCandidate(30, [0, 0, 0], 303), // 20m from both views
    ];
    const viewPositions: readonly [number, number, number][] = [
      [-20, 0, 0],
      [20, 0, 0],
    ];

    const planViewA = allocator.planFrame({
      settings: { ...DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS, edgeSize: 2 },
      extendedLightingAvailable: true,
      cameraPosition: viewPositions[0],
      cameraPositions: viewPositions,
      candidates,
    });
    const allocatorB = new LightFunctionAtlasAllocator();
    const planViewB = allocatorB.planFrame({
      settings: { ...DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS, edgeSize: 2 },
      extendedLightingAvailable: true,
      cameraPosition: viewPositions[1],
      cameraPositions: viewPositions,
      candidates,
    });

    // Entity 20 (minDist=1) -> slot 0, Entity 10 (minDist=2) -> slot 1, Entity 30 (minDist=20) -> slot 2
    expect(planViewA.slotsToBake.map((s) => s.materialHandle)).toEqual([302, 301, 303]);
    expect(planViewB.slotsToBake.map((s) => s.materialHandle)).toEqual([302, 301, 303]);
  });

  it('isolates entity-local VideoAsset LightFunction materials per entity instead of merging slots', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(SpotLight).unwrap();
    world.components.register(PointLight).unwrap();
    world.components.register(LightFunction).unwrap();

    const videoHandle = assets
      .create({ kind: 'video', url: 'https://example.invalid/a.mp4' })
      .unwrap() as AssetHandle<'video'>;
    const videoLfMat = Materials.lightFunction({
      module: 'demo::lf_video',
      parameters: [{ name: 'vid', type: 'texture' }],
      values: { vid: { texture: videoHandle } },
    });
    const videoMatHandle = assets.create(videoLfMat).unwrap() as AssetHandle<'material'>;

    // Two distinct SpotLight entities sharing the SAME video-backed material handle
    const e1 = world
      .spawn(
        { component: Transform, data: { pos: [-2, 3, 0] } },
        { component: GlobalTransform, data: {} },
        { component: SpotLight, data: { direction: [0, -1, 0] } },
        { component: LightFunction, data: { material: videoMatHandle } },
      )
      .unwrap();
    // Entity e2 also has a paired PointLight on the SAME entity -> shares e2's video slot
    const e2 = world
      .spawn(
        { component: Transform, data: { pos: [2, 3, 0] } },
        { component: GlobalTransform, data: {} },
        { component: SpotLight, data: { direction: [0, -1, 0] } },
        { component: PointLight, data: { intensity: 4, range: 8 } },
        { component: LightFunction, data: { material: videoMatHandle } },
      )
      .unwrap();

    const extracted = extractWorldEnvironment(
      world,
      { assets: world.assets },
      createWorldInternalView(world),
      undefined,
    );
    const candidates = collectLightFunctionCandidates(extracted.lights);
    expect(candidates).toHaveLength(3);
    expect(candidates.every((c) => c.lightFunction.usesEntityVideo === true)).toBe(true);

    const allocator = new LightFunctionAtlasAllocator();
    const plan = allocator.planFrame({
      settings: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
      extendedLightingAvailable: true,
      cameraPosition: [0, 0, 5],
      candidates,
    });

    // e1 and e2 MUST get distinct Atlas slots (2 unique slots, 1 same-entity dedup on e2)
    expect(plan.stats.uniqueSlots).toBe(2);
    expect(plan.stats.deduplicatedCount).toBe(1);
    const slotEntities = plan.slotsToBake.map((s) => s.primaryEntityKey).sort((a, b) => a - b);
    expect(slotEntities).toEqual([Number(e1), Number(e2)].sort((a, b) => a - b));
  });
});
