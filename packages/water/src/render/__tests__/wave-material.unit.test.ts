import { readFileSync } from 'node:fs';
import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import {
  type BufferId,
  createWaterAdvancedKernelFeature,
  type KernelAssetApi,
  KernelRenderGraphBuilder,
  type KernelSceneSource,
  type KernelStandardPipelineFrame,
  type KernelStandardRenderObjectInput,
  MAX_WATER_ADVANCED_EXCLUSION_OBBS,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
  WATER_ADVANCED_UBO_BYTES,
} from '@forgeax/engine-render-kernel';
import {
  GlobalTransform,
  Transform,
  WaterBodyInstance,
  WaterExclusionMode,
  WaterExclusionVolume,
} from '@forgeax/engine-scene';
import { SINGLE_LAYER_WATER_WGSL } from '@forgeax/engine-shader';
import { describe, expect, it, vi } from 'vitest';
import { buildWaterBodyGeometry } from '../../body-geometry.js';
import { cookWaterAsset } from '../../index.js';
import { WATER_WAVE_UPLOAD_CAPACITY } from '../../waves.js';
import {
  EcsWaterSync,
  packExclusionObbAffineRows,
  packWaterSlwUniforms,
  selectWaterBodyExclusionVolumes,
  type WaterBodyExclusionCandidate,
} from '../water-surface-sync.js';
import {
  buildWaterSlw4BglShader,
  buildWaterSlwDeferredGbufferShader,
  WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT,
  WATER_MATERIAL_FRAME_LAYOUT,
  WATER_MATERIAL_GROUP1_SLOTS,
  WATER_SLW_EXTRA_VEC4_COUNT,
  WATER_SLW_MAX_EXCLUSION_OBBS,
} from '../wave-material.js';
import { createWaterAssetRegistry } from './water-registry.fixture.js';

function makeSplinePoint(inputKey: number, x: number, z: number) {
  return {
    inputKey,
    positionM: [x, 0, z] as const,
    arriveTangentM: [4, 0, 0] as const,
    leaveTangentM: [4, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 4,
    depthM: 3,
    velocityMPerSec: 1,
    audioIntensity: 0,
  };
}

function makeMockAssets(): { assets: KernelAssetApi; getWrittenUniforms: () => Uint8Array[] } {
  let nextId = 1;
  const written: Uint8Array[] = [];
  const assets: KernelAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    writeBuffer: (_id, data) => {
      written.push(new Uint8Array(data));
      return ok(undefined);
    },
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };
  return { assets, getWrittenUniforms: () => written };
}

describe('Stage 2 S2-B: 4-BGL Stage Visibility, Cook->RenderProxy Purity, DRS UV Safety & 4-Slot Drydock Exclusions', () => {
  it('Deliverable A: tightens waterMeshInstances & drawData to vertex-only and keeps fragment storage buffers <= 4 with 4096 wave capacity intact', () => {
    expect(WATER_WAVE_UPLOAD_CAPACITY).toBe(4096);

    const meshInstEntry = WATER_MATERIAL_FRAME_LAYOUT.find(
      (entry) => entry.binding === WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances,
    );
    expect(meshInstEntry).toEqual({
      binding: WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances,
      visibility: 'vertex',
      kind: 'read-only-storage-buffer',
    });

    const drawDataEntry = WATER_MATERIAL_FRAME_LAYOUT.find(
      (entry) => entry.binding === WATER_MATERIAL_GROUP1_SLOTS.drawData,
    );
    expect(drawDataEntry).toEqual({
      binding: WATER_MATERIAL_GROUP1_SLOTS.drawData,
      visibility: 'vertex',
      kind: 'uniform-buffer',
    });

    const fragmentStorageBuffers = WATER_MATERIAL_FRAME_LAYOUT.filter(
      (entry) =>
        entry.kind === 'read-only-storage-buffer' &&
        (entry.visibility === 'fragment' || entry.visibility === 'vertex-fragment'),
    );
    expect(fragmentStorageBuffers.length).toBe(2);
    expect(fragmentStorageBuffers.length).toBeLessThanOrEqual(4);

    expect(
      WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT.some(
        (entry) => entry.kind === 'read-only-storage-buffer',
      ),
    ).toBe(false);

    const wgsl = buildWaterSlw4BglShader({ forwardExtras: true });
    const fsStart = wgsl.indexOf('@fragment');
    expect(fsStart).toBeGreaterThan(0);
    const fsBody = wgsl.slice(fsStart);
    expect(fsBody).not.toContain('waterMeshTileWords');
    expect(fsBody).not.toContain('waterMeshCoverageContains');
    expect(fsBody).not.toContain('waterMeshWaveBodyIndex');
    expect(fsBody).not.toContain('waterMeshWavePhaseAt');
    expect(fsBody).not.toContain('waterMeshTileIsFar');
    expect(fsBody).not.toContain('waterMeshContinuityWeight');
  });

  it('Deliverable B: enforces strict one-way Cook -> RenderProxy boundary and skips uncooked/unready bodies cleanly without geometry synthesis', () => {
    const syncSource = readFileSync(new URL('../water-surface-sync.ts', import.meta.url), 'utf8');
    expect(syncSource).not.toContain('buildWaterBodyGeometry');
    expect(syncSource).not.toContain('buildCustomDescriptorMesh');
    expect(syncSource).not.toContain('.forEach(');

    const uncookedLake = cookWaterAsset({
      kind: 'water-body',
      type: 'lake',
      zoneGuid: '019a0000-0000-7000-8000-0000000000b1',
      spline: {
        closed: true,
        points: [
          makeSplinePoint(0, -8, -8),
          makeSplinePoint(1, 8, -8),
          makeSplinePoint(2, 8, 8),
          makeSplinePoint(3, -8, 8),
        ],
      },
      baseHeightM: 0,
      overlapPriority: 0,
      maxWaveHeightM: 0.2,
      surfaceMaterialGuid: '019a0000-0000-7000-8000-0000000000b2',
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: { type: 'none', enabled: false },
      queryFootprint: [
        [-8, -8],
        [8, -8],
        [8, 8],
        [-8, 8],
      ],
    }).unwrap();

    const missingMeshGuid = '019a0000-0000-7000-8000-0000000000b9';
    const cookedRiverBase = cookWaterAsset({
      kind: 'water-body',
      type: 'river',
      zoneGuid: '019a0000-0000-7000-8000-0000000000b1',
      spline: {
        closed: false,
        points: [makeSplinePoint(0, -10, 0), makeSplinePoint(1, 10, 0)],
      },
      baseHeightM: 0,
      overlapPriority: 1,
      maxWaveHeightM: 0,
      surfaceMaterialGuid: '019a0000-0000-7000-8000-0000000000b2',
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: { type: 'none', enabled: false },
      queryFootprint: [
        [-10, -2],
        [10, -2],
        [10, 2],
        [-10, 2],
      ],
    }).unwrap();
    const unreadyRiver = { ...cookedRiverBase, riverSegmentMeshGuids: [missingMeshGuid] };

    const assets = createWaterAssetRegistry();
    const lakeHandle = assets.create(uncookedLake).unwrap();
    const riverHandle = assets.create(unreadyRiver).unwrap();
    const world = new World({ assets });
    const lakeEntity = world
      .spawn(
        { component: Transform, data: {} },
        { component: WaterBodyInstance, data: { body: lakeHandle } },
      )
      .unwrap();
    const riverEntity = world
      .spawn(
        { component: Transform, data: {} },
        { component: WaterBodyInstance, data: { body: riverHandle } },
      )
      .unwrap();

    const ensureMesh = vi.fn(() => ok(undefined));
    const ensureMaterial = vi.fn(() => ok(undefined));
    const source = {
      host: { supportsScene4Bgl: true },
      ensureTexture: vi.fn(() => ok(undefined)),
      registerCustomShader: vi.fn(() => ok(undefined)),
      ensureMesh,
      removeMesh: vi.fn(),
      ensureMaterial,
      removeMaterial: vi.fn(),
    } as unknown as KernelSceneSource;

    const upserts: KernelStandardRenderObjectInput[] = [];
    const removed: number[] = [];
    const sync = new EcsWaterSync(source, true);
    sync.sync(world, 0.25, upserts, removed);

    expect(ensureMesh).not.toHaveBeenCalled();
    expect(ensureMaterial).not.toHaveBeenCalled();
    expect(upserts).toHaveLength(0);
    expect(sync.hasActiveWater).toBe(false);
    expect(sync.getUnreadyDiagnostics()).toEqual([
      {
        entity: Number(lakeEntity),
        bodyType: 'lake',
        reason: 'missing-cooked-mesh-guid',
      },
      {
        entity: Number(riverEntity),
        bodyType: 'river',
        reason: 'unresolved-cooked-mesh-asset',
        missingGuid: missingMeshGuid,
      },
    ]);

    // Now register cooked river segment mesh -> river renders while uncooked lake stays skipped
    const cookedRiverGeo = buildWaterBodyGeometry(cookedRiverBase).unwrap();
    const seg0 = cookedRiverGeo.riverSegments[0]?.visibleMesh;
    if (!seg0) throw new Error('expected cooked river segment mesh');
    const segHandle = assets.create(seg0).unwrap();
    bindReceivedAsset(assets, segHandle, missingMeshGuid, 'mesh');
    sync.sync(world, 0.5, upserts, removed);

    expect(ensureMesh).toHaveBeenCalledTimes(1);
    expect(upserts).toHaveLength(1);
    expect(sync.hasActiveWater).toBe(true);
    expect(sync.getUnreadyDiagnostics()).toEqual([
      {
        entity: Number(lakeEntity),
        bodyType: 'lake',
        reason: 'missing-cooked-mesh-guid',
      },
    ]);

    // Uncooked custom body without customMeshOverrideGuid / visibleMeshGuid stays skipped cleanly
    const uncookedCustomAsset = cookWaterAsset({
      kind: 'water-body',
      type: 'custom',
      zoneGuid: '019a0000-0000-7000-8000-0000000000b1',
      spline: {
        closed: false,
        points: [makeSplinePoint(0, -4, 0), makeSplinePoint(1, 4, 0)],
      },
      baseHeightM: 0,
      overlapPriority: 2,
      maxWaveHeightM: 0,
      surfaceMaterialGuid: '019a0000-0000-7000-8000-0000000000b2',
      flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
      collision: { type: 'none', enabled: false },
      queryFootprint: [
        [-4, -2],
        [4, -2],
        [4, 2],
        [-4, 2],
      ],
    }).unwrap();
    const uncookedCustomHandle = assets.create(uncookedCustomAsset).unwrap();
    const customEntity = world
      .spawn(
        { component: Transform, data: {} },
        { component: WaterBodyInstance, data: { body: uncookedCustomHandle } },
      )
      .unwrap();
    sync.sync(world, 0.75, upserts, removed);
    expect(ensureMesh).toHaveBeenCalledTimes(1);
    expect(sync.getUnreadyDiagnostics()).toContainEqual({
      entity: Number(customEntity),
      bodyType: 'custom',
      reason: 'missing-cooked-mesh-guid',
    });
  });

  it('Deliverable C: maintains 16-byte WGSL uniform alignment and wires 0.55-texel sub-viewport / DRS refraction UV clamping', () => {
    expect((WATER_SLW_EXTRA_VEC4_COUNT * 16) % 16).toBe(0);
    expect(WATER_SLW_EXTRA_VEC4_COUNT * 16).toBe(592);
    expect(WATER_ADVANCED_UBO_BYTES % 16).toBe(0);
    expect(WATER_ADVANCED_UBO_BYTES).toBe(1856);

    const scratch = new Float32Array(WATER_SLW_EXTRA_VEC4_COUNT * 4);
    packWaterSlwUniforms(scratch, {
      elapsedSeconds: 1.5,
      waterLevelY: 0,
      fixedWaterDepthM: 4,
      matAsset: undefined,
      farBounds: [0, 0, 0, 0],
      subViewportSizePx: [320, 180],
    });
    expect(scratch[16 * 4 + 2]).toBe(320);
    expect(scratch[16 * 4 + 3]).toBe(180);

    expect(SINGLE_LAYER_WATER_WGSL).toContain('fn waterRefractionSafeUvMinMax(');
    expect(SINGLE_LAYER_WATER_WGSL).toContain('fn waterClampRefractionUv(');
    expect(SINGLE_LAYER_WATER_WGSL).toContain('vec2<f32>(0.55)');
    const kernelWgsl = buildWaterSlw4BglShader();
    expect(kernelWgsl).toContain('fn slwActiveSubViewportRectPx(');
    expect(kernelWgsl).toContain('u_view.frame_time_viewport.zw');
  });

  it('Deliverable D: keeps WATER_SLW_MAX_EXCLUSION_OBBS = 4, filters by mode + AABB overlap before camera distance ranking, and packs drydock underwater exclusions', () => {
    expect(WATER_SLW_MAX_EXCLUSION_OBBS).toBe(4);
    expect(MAX_WATER_ADVANCED_EXCLUSION_OBBS).toBe(4);

    const makeObb = (
      tx: number,
      tz: number,
      mode: number,
      targetBodies: readonly number[],
    ): WaterBodyExclusionCandidate => {
      const worldMatrixM = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, 0, tz, 1]);
      const centerM = [0, 0, 0] as const;
      const halfExtentsM = [3, 4, 3] as const;
      const affineRows = new Float32Array(12);
      packExclusionObbAffineRows(affineRows, 0, { worldMatrixM, centerM, halfExtentsM });
      return { mode, targetBodies, worldMatrixM, centerM, halfExtentsM, affineRows };
    };

    const bodyEntity = 42;
    const bodyAabb = [-50, -5, -50, 50, 5, 50] as const;
    const camPos = [0, -1.5, 0] as const;

    // 1. Closest to camera (at origin), but mode=addListed targeting body 99 -> MUST be filtered out!
    const excludedOtherBody = makeObb(0, 0, WaterExclusionMode.addListedBodiesToExclusion, [99]);
    // 2. mode=removeListed listing body 42 -> does NOT exclude body 42 -> MUST be filtered out!
    const exemptedThisBody = makeObb(
      1,
      0,
      WaterExclusionMode.removeListedBodiesFromExclusion,
      [42],
    );
    // 3. Outside bodyAabb (tx = 200) -> disjoint AABB -> MUST be filtered out!
    const disjointAabb = makeObb(200, 0, WaterExclusionMode.removeListedBodiesFromExclusion, []);
    // 4..8: Five valid applicable & overlapping OBBs at distances 30m, 0m (enclosing camera!), 20m, 5m, 12m
    const validFar30 = makeObb(33, 0, WaterExclusionMode.removeListedBodiesFromExclusion, []);
    const validEnclosing = makeObb(0.5, 0, WaterExclusionMode.addListedBodiesToExclusion, [42]);
    const valid20 = makeObb(23, 0, WaterExclusionMode.removeListedBodiesFromExclusion, [99]);
    const valid5 = makeObb(8, 0, WaterExclusionMode.removeListedBodiesFromExclusion, []);
    const valid12 = makeObb(15, 0, WaterExclusionMode.addListedBodiesToExclusion, [42, 99]);

    const candidates = [
      excludedOtherBody,
      exemptedThisBody,
      disjointAabb,
      validFar30,
      valid20,
      valid12,
      valid5,
      validEnclosing,
    ];
    const scratchOut: WaterBodyExclusionCandidate[] = [];
    const scratchDist = new Float64Array(WATER_SLW_MAX_EXCLUSION_OBBS);

    const selected = selectWaterBodyExclusionVolumes(
      candidates,
      bodyEntity,
      bodyAabb,
      camPos,
      scratchOut,
      scratchDist,
    );
    expect(selected).toBe(scratchOut);
    expect(selected).toEqual([validEnclosing, valid5, valid12, valid20]);

    // Verify WaterAdvanced underwater post-process feature packs 16-byte aligned drydock OBB + bodyMask
    const { assets } = makeMockAssets();
    const featureHandle = createWaterAdvancedKernelFeature(assets, {
      stage: 'post',
      hdrFormat: 'rgba8unorm',
    }).unwrap();
    featureHandle.setParams({
      active: true,
      bodies: [
        {
          level: 0,
          waveAmplitude: 0.2,
          boundsMinXZ: [-100, -100],
          boundsMaxXZ: [100, 100],
        },
      ],
      exclusionVolumes: [
        {
          worldMatrixM: validEnclosing.worldMatrixM,
          centerM: validEnclosing.centerM,
          halfExtentsM: validEnclosing.halfExtentsM,
          bodyMask: 0b1,
        },
      ],
      aboveWaterSurfaceHandled: true,
    });

    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const addRasterSpy = vi.spyOn(builder, 'addRasterPass');
    const colorTex = builder
      .importTexture(
        'src-color',
        { format: 'rgba8unorm', width: 16, height: 16 },
        () => 1 as TextureId,
      )
      .unwrap();
    const depthTex = builder
      .importTexture(
        'src-depth',
        { format: 'depth32float', width: 16, height: 16 },
        () => 2 as TextureId,
      )
      .unwrap();
    let currentColor = colorTex;
    featureHandle.feature
      .install(builder, {
        sceneColor: colorTex,
        currentColor,
        sceneDepth: depthTex,
        outputTarget: colorTex,
        setCurrentColor: (next) => {
          currentColor = next;
        },
      })
      .unwrap();

    expect(builder.compile({ surfaceSize: { width: 16, height: 16 } }).ok).toBe(true);
    expect(addRasterSpy).toHaveBeenCalledTimes(1);
    let uploadedUbo: Uint8Array | undefined;
    addRasterSpy.mock.calls[0]?.[1].prepare?.(
      {
        width: 16,
        height: 16,
        sampleCount: 1,
        supportsScene4Bgl: true,
        elapsedSeconds: 1.0,
        postSampler: 1 as SamplerId,
        camera: {
          position: [0.5, -2.0, 0],
          viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
          view: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
          proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
          clearColor: [0, 0, 0, 1],
        },
      } as unknown as KernelStandardPipelineFrame,
      {
        writeUniform: (bytes: Uint8Array) => {
          uploadedUbo = new Uint8Array(bytes);
          return { offset: 0, length: bytes.byteLength };
        },
        beginBindingSet: () => ({
          bindUniformSlice: () => {},
          bindSampler: () => {},
          finish: () => 1 as never,
        }),
        bindTexture: () => {},
      } as never,
    );

    if (!uploadedUbo) throw new Error('expected WaterAdvanced uniform upload');
    expect(uploadedUbo.byteLength).toBe(WATER_ADVANCED_UBO_BYTES);
    const u32 = new Uint32Array(
      uploadedUbo.buffer,
      uploadedUbo.byteOffset,
      uploadedUbo.byteLength / 4,
    );
    // Exclusion slot 0 starts at float 400 (48 + 8 * 44), meta.x is at float 412
    expect(u32[412]).toBe(0b1);
    featureHandle.dispose();

    // Verify EcsWaterSync pools exclusion Float32Arrays in-place across frames without reallocating
    const cookedLake = cookWaterAsset({
      kind: 'water-body',
      type: 'lake',
      zoneGuid: '019a0000-0000-7000-8000-0000000000d1',
      spline: {
        closed: true,
        points: [
          makeSplinePoint(0, -12, -12),
          makeSplinePoint(1, 12, -12),
          makeSplinePoint(2, 12, 12),
          makeSplinePoint(3, -12, 12),
        ],
      },
      baseHeightM: 0,
      overlapPriority: 0,
      maxWaveHeightM: 0,
      surfaceMaterialGuid: '019a0000-0000-7000-8000-0000000000d2',
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: { type: 'none', enabled: false },
      queryFootprint: [
        [-12, -12],
        [12, -12],
        [12, 12],
        [-12, 12],
      ],
    }).unwrap();
    const lakeMeshGuid = '019a0000-0000-7000-8000-0000000000d3';
    const lakeGeo = buildWaterBodyGeometry(cookedLake).unwrap();
    if (!lakeGeo.visibleMesh) throw new Error('expected cooked lake mesh');
    const reg = createWaterAssetRegistry();
    const lakeMeshHandle = reg.create(lakeGeo.visibleMesh).unwrap();
    bindReceivedAsset(reg, lakeMeshHandle, lakeMeshGuid, 'mesh');
    const bodyHandle = reg.create({ ...cookedLake, visibleMeshGuid: lakeMeshGuid }).unwrap();
    const ecsWorld = new World({ assets: reg });
    ecsWorld
      .spawn(
        { component: Transform, data: {} },
        { component: WaterBodyInstance, data: { body: bodyHandle } },
      )
      .unwrap();
    const exEntity = ecsWorld
      .spawn(
        { component: Transform, data: { pos: [2, 0, 0] } },
        { component: GlobalTransform, data: {} },
        {
          component: WaterExclusionVolume,
          data: {
            mode: WaterExclusionMode.removeListedBodiesFromExclusion,
            waterBodies: [],
            centerM: [0, 0, 0],
            halfExtentsM: [3, 4, 3],
          },
        },
      )
      .unwrap();

    let latestExtraParams: Float32Array | undefined;
    const mockSource = {
      host: { supportsScene4Bgl: true },
      ensureTexture: () => ok(undefined),
      registerCustomShader: () => ok(undefined),
      ensureMesh: () => ok(undefined),
      removeMesh: () => {},
      ensureMaterial: (mat: { readonly extraParams?: Float32Array }) => {
        latestExtraParams = mat.extraParams;
        return ok(undefined);
      },
      removeMaterial: () => {},
    } as unknown as KernelSceneSource;

    const ecsSync = new EcsWaterSync(mockSource, { supportsScene4Bgl: true, assets });
    const frameUpserts: KernelStandardRenderObjectInput[] = [];
    const frameRemoved: number[] = [];
    // Warm-up frame establishes pooled exclusion capacity
    ecsSync.sync(ecsWorld, 0.1, frameUpserts, frameRemoved, [0, 2, 0]);
    expect(latestExtraParams?.[17 * 4 + 3]).toBeCloseTo(-2 / 3, 5);

    const OriginalFloat32Array = globalThis.Float32Array;
    let steadyFrameF32Allocs = 0;
    globalThis.Float32Array = new Proxy(OriginalFloat32Array, {
      construct(target, args, newTarget) {
        steadyFrameF32Allocs++;
        return Reflect.construct(target, args, newTarget);
      },
    });
    try {
      // Move exclusion volume and advance time: zero Float32Array allocations in steady capacity!
      ecsWorld.set(exEntity, Transform, { pos: [4.5, 0, 0] }).unwrap();
      ecsSync.sync(ecsWorld, 0.2, frameUpserts, frameRemoved, [1, 2, 0]);
    } finally {
      globalThis.Float32Array = OriginalFloat32Array;
    }
    expect(steadyFrameF32Allocs).toBe(0);
    expect(latestExtraParams?.[17 * 4 + 3]).toBeCloseTo(-4.5 / 3, 5);
    ecsSync.dispose();
  });

  it('applies transparent atmospheric aerial perspective and view fog to Forward and Deferred SLW shaders', () => {
    const forwardWgsl = buildWaterSlw4BglShader();
    const deferredCompactWgsl = buildWaterSlwDeferredGbufferShader(true);
    const deferredFullWgsl = buildWaterSlwDeferredGbufferShader(false);
    for (const wgsl of [forwardWgsl, deferredCompactWgsl, deferredFullWgsl]) {
      expect(wgsl).toContain('apply_transparent_aerial(');
      expect(wgsl).toContain('apply_view_fog(');
    }
  });

  it('evaluates SLW volume in-scattering and backlit crest SSS continuously across wave slopes without a dot(n, l) <= 0 cliff', () => {
    const forwardWgsl = buildWaterSlw4BglShader();
    const deferredWgsl = buildWaterSlwDeferredGbufferShader(false);
    for (const wgsl of [forwardWgsl, deferredWgsl]) {
      const fsStart = wgsl.indexOf('fn fs_main');
      expect(fsStart).toBeGreaterThan(0);
      const fsBody = wgsl.slice(fsStart);
      expect(fsBody).not.toContain('if (dot(n, l) <= 0.0)');
      expect(fsBody).toContain('_slw_light_horizon');
      expect(fsBody).toContain('_slw_crest_sss');
    }
  });

  it('aligns SLW normal sampling with UE 5.8 M_Water_Master 3-tap/2-tap Golden Ratio offsets without distant -2.0 bias', () => {
    const forwardWgsl = buildWaterSlw4BglShader();
    const deferredWgsl = buildWaterSlwDeferredGbufferShader(false);
    for (const wgsl of [forwardWgsl, deferredWgsl]) {
      expect(wgsl).toContain('(0.4181, 0.3548)');
      expect(wgsl).toContain('(0.864861, 0.148384)');
      expect(wgsl).toContain('_slw_normal_near_c');
      expect(wgsl).not.toContain('- vec3<f32>(2.0)');
    }
  });

  it('aligns SLW foam contact fade, porous masking, shadow-safe emissive, and ShoreOpacity with UE 5.9.0', () => {
    const forwardWgsl = buildWaterSlw4BglShader();
    const deferredWgsl = buildWaterSlwDeferredGbufferShader(false);
    for (const wgsl of [forwardWgsl, deferredWgsl]) {
      expect(wgsl).toContain('_slw_depth_fade');
      expect(wgsl).toContain('_slw_foam_a * mix(0.28, 1.35, _slw_foam_b)');
      expect(wgsl).not.toContain('u_mat.extra[11u].x * 2.5');
      expect(wgsl).toContain('_slw_foam_pattern * _slw_foam_drive');
      expect(wgsl).not.toContain('_slw_porous - 1.0 + 2.0 * _slw_foam_drive');
      expect(wgsl).toContain('_slw_shore_opacity');
      expect(wgsl).toContain('base = vec3<f32>(0.93, 0.96, 0.99) * _slw_foam_cov;');
      expect(wgsl).not.toContain('* _slw_foam_cov * 0.15');
      expect(wgsl).toContain('let isClipmap = u_mat.extra[30u].x >= 0.5;');
    }
  });

  it('packs WaterZone.farMaterialGuid optical params (extra[32..36]) and causticsMaxIntensity (extra[36].w)', () => {
    const scratch = new Float32Array(WATER_SLW_EXTRA_VEC4_COUNT * 4);
    const innerMat = {
      kind: 'material',
      values: {
        absorptionPerM: [0.45, 0.09, 0.04],
        scatteringPerM: [0.02, 0.06, 0.07],
        roughness: 0.02,
        specular: 0.25,
        causticsMaxIntensity: 1.4,
      },
    } as unknown as MaterialAsset;
    const farMat = {
      kind: 'material',
      values: {
        absorptionPerM: [1.6, 0.42, 0.12],
        scatteringPerM: [0.006, 0.018, 0.045],
        roughness: 0.08,
        fresnelRoughness: 0.22,
        distantNormalStrength: 0.14,
        distantNormalTilingM: 180,
        foamAmount: 0.15,
        normalStrength: 0.09,
        specular: 0.3,
        phaseG: 0.35,
      },
    } as unknown as MaterialAsset;

    packWaterSlwUniforms(scratch, {
      elapsedSeconds: 2.0,
      waterLevelY: 0,
      fixedWaterDepthM: 12,
      matAsset: innerMat,
      farMatAsset: farMat,
      farBounds: [64, 64, 8192, 8192],
    });

    expect(scratch[32 * 4 + 0]).toBeCloseTo(1.6, 5);
    expect(scratch[32 * 4 + 1]).toBeCloseTo(0.42, 5);
    expect(scratch[32 * 4 + 2]).toBeCloseTo(0.12, 5);
    expect(scratch[32 * 4 + 3]).toBeCloseTo(0.35, 5);
    expect(scratch[33 * 4 + 0]).toBeCloseTo(0.006, 5);
    expect(scratch[33 * 4 + 1]).toBeCloseTo(0.018, 5);
    expect(scratch[33 * 4 + 2]).toBeCloseTo(0.045, 5);
    expect(scratch[35 * 4 + 0]).toBeCloseTo(0.08, 5);
    expect(scratch[35 * 4 + 1]).toBeCloseTo(0.22, 5);
    expect(scratch[35 * 4 + 2]).toBeCloseTo(0.14, 5);
    expect(scratch[35 * 4 + 3]).toBeCloseTo(180, 5);
    expect(scratch[36 * 4 + 0]).toBe(1.0);
    expect(scratch[36 * 4 + 1]).toBeCloseTo(0.15, 5);
    expect(scratch[36 * 4 + 2]).toBeCloseTo(0.09, 5);
    expect(scratch[36 * 4 + 3]).toBeCloseTo(1.4, 5);

    const forwardWgsl = buildWaterSlw4BglShader();
    const deferredWgsl = buildWaterSlwDeferredGbufferShader(false);
    for (const wgsl of [forwardWgsl, deferredWgsl]) {
      expect(wgsl).toContain('fn slwEvalSeabedCaustics(');
      expect(wgsl).toContain('_slw_far_mat_t');
      expect(wgsl).toContain('_slw_caustics_intensity');
    }
  });
});
