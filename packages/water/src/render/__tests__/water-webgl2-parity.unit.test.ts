import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import {
  type BufferId,
  createWaterAdvancedKernelFeature,
  err,
  type KernelAssetApi,
  KernelRenderGraphBuilder,
  type KernelSceneSource,
  type KernelStandardPipelineFrame,
  type KernelStandardRenderObjectInput,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
  WATER_UNDERWATER_SHADER_AUTHORITY,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform, WaterBodyInstance } from '@forgeax/engine-scene';
import {
  SINGLE_LAYER_WATER_WGSL,
  WATER_UNDERWATER_MSAA_WGSL,
  WATER_UNDERWATER_WGSL,
} from '@forgeax/engine-shader';
import { describe, expect, it, vi } from 'vitest';
import { buildWaterBodyGeometry } from '../../body-geometry.js';
import { cookWaterAsset, WATER_WAVE_LWC_TILE_LENGTH_M } from '../../index';
import { createWaterMeshLayoutReceipt } from '../../water-mesh.js';
import {
  EcsWaterSync,
  packExclusionObbAffineRows,
  packWaterSlwUniforms,
  resolveBodyCookedWaves,
  type WaterRegistryLike,
} from '../water-surface-sync';
import {
  buildWaterMeshInstanceUpload,
  buildWaterSlw4BglShader,
  buildWaterSlwDeferredGbufferShader,
  WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT,
  WATER_MATERIAL_FRAME_BINDINGS,
  WATER_MATERIAL_FRAME_LAYOUT,
  WATER_MATERIAL_FRAME_LAYOUT_SCHEMA_VERSION,
  WATER_MESH_INSTANCE_STRIDE_BYTES,
  WATER_SINGLE_LAYER_AUTHORITATIVE_WGSL,
  WATER_SLW_EXTRA_VEC4_COUNT,
  WATER_SLW_SHADER_AUTHORITY,
  WaterKernelMaterialFramePool,
} from '../wave-material';
import { createWaterAssetRegistry } from './water-registry.fixture';

function createMockKernelAssets() {
  let nextId = 1;
  const shaders: {
    id: ShaderProgramId;
    label?: string;
    code: string;
    colorFormats?: readonly string[];
  }[] = [];
  const assets: KernelAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: (desc) => {
      const id = nextId++ as ShaderProgramId;
      shaders.push({
        id,
        label: desc.label,
        code: desc.code ?? '',
        colorFormats: desc.colorFormats,
      });
      return ok(id);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };
  return { assets, shaders };
}

function createWaterTestWorld() {
  const point = (inputKey: number, x: number, z: number) => ({
    inputKey,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 2,
    depthM: 4,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  const cookedBody = cookWaterAsset({
    kind: 'water-body',
    type: 'lake',
    zoneGuid: '019a0000-0000-7000-8000-0000000000a1',
    spline: {
      closed: true,
      points: [point(0, -10, -10), point(1, 10, -10), point(2, 10, 10), point(3, -10, 10)],
    },
    baseHeightM: 0,
    overlapPriority: 0,
    maxWaveHeightM: 0,
    surfaceMaterialGuid: '019a0000-0000-7000-8000-0000000000a2',
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-10, -10],
      [10, -10],
      [10, 10],
      [-10, 10],
    ],
  }).unwrap();
  const cookedGeo = buildWaterBodyGeometry(cookedBody).unwrap();
  const visibleMeshGuid = '019a0000-0000-7000-8000-0000000000a3';
  const assets = createWaterAssetRegistry();
  if (!cookedGeo.visibleMesh) throw new Error('expected cooked lake visibleMesh');
  const meshHandle = assets.create(cookedGeo.visibleMesh).unwrap();
  bindReceivedAsset(assets, meshHandle, visibleMeshGuid, 'mesh');
  const bodyHandle = assets.create({ ...cookedBody, visibleMeshGuid }).unwrap();
  const world = new World({ assets });
  world
    .spawn(
      { component: Transform, data: {} },
      {
        component: GlobalTransform,
        data: { world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) },
      },
      { component: WaterBodyInstance, data: { body: bodyHandle } },
    )
    .unwrap();
  return world;
}

describe('SLW Authoritative WGSL, Structured WATER_MATERIAL_FRAME_BINDINGS & WebGL2 Fallback', () => {
  it('binds WATER_MATERIAL_FRAME_BINDINGS (0..8, schema v3), single-layer-water.wgsl refraction depth rejection, and Deferred GBuffer IDs', () => {
    expect(WATER_SLW_SHADER_AUTHORITY).toBe('forgeax::single-layer-water');
    expect(WATER_SINGLE_LAYER_AUTHORITATIVE_WGSL).toBe(SINGLE_LAYER_WATER_WGSL);
    expect(WATER_MATERIAL_FRAME_LAYOUT_SCHEMA_VERSION).toBe(3);
    expect(WATER_MATERIAL_FRAME_BINDINGS).toEqual({
      bodyData: 0,
      waves: 1,
      waterInfo: 2,
      waterInfoSampler: 3,
      waterInfoDescriptor: 4,
      drawData: 5,
      waterMeshInstances: 6,
      bakedDescriptors: 7,
      bakedSamples: 8,
    });

    const forwardWgsl = buildWaterSlw4BglShader();
    expect(forwardWgsl).toContain(
      '@group(1) @binding(1) var<storage, read> waterBodyData: array<WaterBodyData>;',
    );
    expect(forwardWgsl).toContain(
      '@group(1) @binding(2) var<storage, read> waterGerstnerWaves: array<WaterGerstnerWave>;',
    );
    expect(forwardWgsl).toContain('@group(1) @binding(3) var waterInfoTexture: texture_2d<f32>;');
    expect(forwardWgsl).toContain(
      '@group(1) @binding(5) var<uniform> waterInfoDescriptor: WaterInfoDescriptor;',
    );
    expect(forwardWgsl).toContain(
      '@group(1) @binding(6) var<uniform> waterMaterialDrawData: WaterMaterialDrawData;',
    );
    expect(forwardWgsl).toContain(
      '@group(1) @binding(7) var<storage, read> waterMeshTileWords: array<u32>;',
    );
    expect(forwardWgsl).toContain(
      '@group(1) @binding(10) var surfaceRawDepthTexture: texture_depth_2d;',
    );
    expect(forwardWgsl).toContain('fn waterRefractedSceneSample(');
    expect(forwardWgsl).not.toContain('waterMeshTransitionContinuity');
    expect(forwardWgsl).toContain('fn evaluateWaterWavesVertex(');
    expect(forwardWgsl).not.toContain('t_metallic_roughness');
    expect(forwardWgsl).not.toContain('t_occlusion');
    expect(forwardWgsl).not.toContain('t_emissive');
    expect(forwardWgsl).not.toContain('NormalDetailTex');
    expect(forwardWgsl).toContain('if (!_slw_visible) {');
    expect(forwardWgsl).toContain('discard;');
    expect(forwardWgsl).toContain('fn slwExcludedByVolumes(');
    expect(WATER_MATERIAL_FRAME_LAYOUT.some((entry) => entry.binding === 16)).toBe(false);

    const fragTextures = WATER_MATERIAL_FRAME_LAYOUT.filter(
      (e) =>
        (e.kind === 'texture-2d' || e.kind === 'texture-depth-2d') &&
        (e.visibility === 'fragment' || e.visibility === 'vertex-fragment'),
    );
    expect(fragTextures.length).toBeLessThanOrEqual(8);
    expect(
      WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT.some((e) => e.kind === 'read-only-storage-buffer'),
    ).toBe(false);

    const compactWgsl = buildWaterSlwDeferredGbufferShader(true, {
      ssrAdmitted: true,
      motionOutput: 'velocity',
    });
    expect(compactWgsl).toContain('const COMPACT_SINGLE_LAYER_WATER : u32 = 10u;');
    expect(compactWgsl).toContain('encodeCompactWaterGBuffer(');
    expect(compactWgsl).toContain('encodeSceneVelocity(');
    expect(compactWgsl).toContain('return WaterDeferredSlwOutput(');
    expect(compactWgsl).not.toContain('return vec4<f32>(lit_out,');
    expect(compactWgsl).toContain('COMPACT_WATER_FLAG_REFLECTIONS | COMPACT_WATER_FLAG_SSR');

    const fullWgsl = buildWaterSlwDeferredGbufferShader(false, {
      ssrAdmitted: false,
      motionOutput: 'temporal',
    });
    expect(fullWgsl).toContain('const STANDARD_GBUFFER_SINGLE_LAYER_WATER_BIT : u32 = 1u << 20u;');
    expect(fullWgsl).toContain('encodeFullWaterGBufferNormal(');
    expect(fullWgsl).toContain('encodeFullWaterGBufferSpecular(');
    expect(fullWgsl).toContain('packSceneTemporalV1(');
    expect(fullWgsl).toContain('return WaterDeferredSlwOutput(');

    const tileBytes = new Uint8Array(WATER_MESH_INSTANCE_STRIDE_BYTES);
    const covBytes = new Uint8Array(0);
    const packedTiles = buildWaterMeshInstanceUpload([
      {
        drawKey: 'tile-0',
        bodyGuid: '019a0000-0000-7000-8000-0000000000a1',
        bodyGeneration: 0,
        zoneGeneration: 0,
        viewIdentity: 'primary',
        transitionTargets: [],
        bytes: tileBytes,
        coverageBytes: covBytes,
        layout: createWaterMeshLayoutReceipt(tileBytes, covBytes),
      },
    ]);
    expect(packedTiles.dynamicOffsets.get('tile-0')).toBe(256);
  });

  it('keeps SLW active via uniform-PBR on WebGL2 when supportsScene4Bgl is false', () => {
    const world = createWaterTestWorld();
    const materials: unknown[] = [];
    const registerCustomShader = vi.fn(() => ok(undefined));
    const source = {
      host: { supportsScene4Bgl: false },
      ensureTexture: vi.fn(() => ok(undefined)),
      registerCustomShader,
      ensureMesh: vi.fn(() => ok(undefined)),
      removeMesh: vi.fn(),
      ensureMaterial: vi.fn((desc: unknown) => {
        materials.push(desc);
        return ok(undefined);
      }),
    } as unknown as KernelSceneSource;

    const upserts: KernelStandardRenderObjectInput[] = [];
    const removed: number[] = [];
    const sync = new EcsWaterSync(source);
    sync.sync(world, 1.0, upserts, removed);

    expect(registerCustomShader).not.toHaveBeenCalled();
    expect(sync.hasActiveWater).toBe(true);
    expect(materials.length).toBeGreaterThan(0);
    expect(upserts.length).toBeGreaterThan(0);
    expect(materials[0]).toMatchObject({
      queue: 2550,
      alphaMode: 'blend',
      doubleSided: true,
      ior: 1.333,
    });
    expect(materials[0]).not.toHaveProperty('customShaderKey');
  });

  it('falls back cleanly to uniform-PBR if registerCustomShader fails on a 4-BGL host', () => {
    const world = createWaterTestWorld();
    const materials: unknown[] = [];
    const registerCustomShader = vi.fn(() =>
      err('validation-failed', 'simulated custom shader rejection'),
    );
    const source = {
      host: { supportsScene4Bgl: true },
      ensureTexture: vi.fn(() => ok(undefined)),
      registerCustomShader,
      ensureMesh: vi.fn(() => ok(undefined)),
      removeMesh: vi.fn(),
      ensureMaterial: vi.fn((desc: unknown) => {
        materials.push(desc);
        return ok(undefined);
      }),
    } as unknown as KernelSceneSource;

    const upserts: KernelStandardRenderObjectInput[] = [];
    const removed: number[] = [];
    const sync = new EcsWaterSync(source, true);
    sync.sync(world, 0.5, upserts, removed);

    expect(registerCustomShader).toHaveBeenCalledTimes(1);
    expect(sync.hasActiveWater).toBe(true);
    expect(upserts.length).toBeGreaterThan(0);
    expect(materials[0]).toMatchObject({ queue: 2550, alphaMode: 'blend' });
    expect(materials[0]).not.toHaveProperty('customShaderKey');
  });

  it('caches CookedGerstnerWaveSet by (waveSetGuid, revision), packs 3D OBB exclusion volumes, and skips static wave/baked writeBuffer on animation frames', () => {
    // 1. Verify (waveSetGuid, revision) caching avoids per-frame re-cooking until revision changes
    let currentRevision = 1;
    let snapshotReads = 0;
    const waveSetGuid = '019a0000-0000-7000-8000-0000000000w1';
    const cookedWaveSetAsset = cookWaterAsset({
      kind: 'water-wave-set',
      waveSource: {
        kind: 'predefined',
        waves: [{ directionXZ: [1, 0], wavelengthM: 12, amplitudeM: 0.25, steepness: 0.2 }],
      },
      depthMaskM: 4,
      maxWaveHeightM: 0.3,
      timeSource: 'scene-clock',
    }).unwrap();
    const mockRegistry: WaterRegistryLike = {
      findByGuid: (guid) => (guid === waveSetGuid ? (7 as never) : undefined),
      revision: () => ({ ok: true, value: currentRevision }),
      snapshot: () => ({
        ok: true,
        value: {
          read: <T>() => {
            snapshotReads++;
            return { ok: true, value: cookedWaveSetAsset as unknown as T };
          },
          dispose: () => {},
        },
      }),
    };
    const oceanStub = {
      kind: 'water-body',
      type: 'ocean',
      waveSetGuid,
      maxWaveHeightM: 0.3,
    } as never;
    const firstCook = resolveBodyCookedWaves(mockRegistry, oceanStub);
    const secondCook = resolveBodyCookedWaves(mockRegistry, oceanStub);
    expect(secondCook).toBe(firstCook);
    expect(snapshotReads).toBe(1);
    currentRevision = 2;
    const thirdCook = resolveBodyCookedWaves(mockRegistry, oceanStub);
    expect(snapshotReads).toBe(2);
    expect(thirdCook.rev).toBe(2);

    // 2. Verify 3D OBB exclusion volume inverse affine packing & SLW uniform layout
    const uniforms = new Float32Array(WATER_SLW_EXTRA_VEC4_COUNT * 4);
    const identityMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, -4, 1];
    expect(
      packExclusionObbAffineRows(uniforms, 0, {
        worldMatrixM: identityMatrix,
        centerM: [0, 0, 0],
        halfExtentsM: [5, 2, 4],
      }),
    ).toBe(true);
    // Point (12.5, 1, -2) -> q = ((12.5 - 10)/5, 1/2, (-2 + 4)/4) = (0.5, 0.5, 0.5) <= 1
    const qx = (uniforms[0] ?? 0) * 12.5 + (uniforms[3] ?? 0);
    const qy = (uniforms[5] ?? 0) * 1.0 + (uniforms[7] ?? 0);
    const qz = (uniforms[10] ?? 0) * -2.0 + (uniforms[11] ?? 0);
    expect(qx).toBeCloseTo(0.5, 5);
    expect(qy).toBeCloseTo(0.5, 5);
    expect(qz).toBeCloseTo(0.5, 5);

    packWaterSlwUniforms(uniforms, {
      elapsedSeconds: 1.0,
      waterLevelY: 0,
      fixedWaterDepthM: 4,
      matAsset: undefined,
      farBounds: [0, 0, 0, 0],
      exclusionVolumes: [
        { worldMatrixM: identityMatrix, centerM: [0, 0, 0], halfExtentsM: [5, 2, 4] },
      ],
    });
    expect(uniforms[17 * 4]).toBeCloseTo(0.2, 5);

    // 3. Verify WaterKernelMaterialFramePool skips waveBuf/bakedDescBuf/bakedSamplesBuf writeBuffer on steady animation frames
    const bufferLabels = new Map<BufferId, string>();
    const writesByLabel = new Map<string, number>();
    let nextBufferId = 1;
    const poolAssets: KernelAssetApi = {
      ...createMockKernelAssets().assets,
      createBuffer: (desc) => {
        const id = nextBufferId++ as BufferId;
        bufferLabels.set(id, desc.label ?? `buf-${id}`);
        return ok(id);
      },
      writeBuffer: (id) => {
        const label = bufferLabels.get(id) ?? 'unknown';
        writesByLabel.set(label, (writesByLabel.get(label) ?? 0) + 1);
        return ok(undefined);
      },
    };
    const framePool = new WaterKernelMaterialFramePool();
    const makeFrameBody = (timeSeconds: number) => ({
      worldId: 1,
      worldIdentity: 'ecs-water-world',
      bodyGuid: 'ecs-water-body-1',
      waveSetGuid,
      bodyGeneration: 1,
      zoneGeneration: 1,
      waveSet: firstCook.waveSet,
      timeSeconds,
      previousTimeSeconds: Math.max(0, timeSeconds - 0.016),
      baseHeightM: 0,
      tileOriginWorldXZ: [0, 0] as const,
      tileLengthM: WATER_WAVE_LWC_TILE_LENGTH_M,
      supportsWaves: true,
      usesFlatSurfaceHeight: true,
      meshEdgeOverlayEnabled: false,
      heightSource: {
        kind: 'fixed' as const,
        fixedHeightM: 0,
        fixedDepthM: 4,
        fixedVelocityXZ: [0, 0] as const,
      },
    });
    expect(framePool.uploadFrame(poolAssets, [makeFrameBody(0.2)], [undefined])).toBeDefined();
    expect(writesByLabel.get('water.frame.gerstner-waves')).toBe(1);
    expect(writesByLabel.get('water.frame.baked-descriptors')).toBe(1);
    expect(writesByLabel.get('water.frame.baked-samples')).toBe(1);

    // Advance animation clock across 2 frames without mutating waveSet or baked grids
    expect(framePool.uploadFrame(poolAssets, [makeFrameBody(0.5)], [undefined])).toBeDefined();
    expect(framePool.uploadFrame(poolAssets, [makeFrameBody(1.0)], [undefined])).toBeDefined();
    expect(writesByLabel.get('water.frame.gerstner-waves')).toBe(1);
    expect(writesByLabel.get('water.frame.baked-descriptors')).toBe(1);
    expect(writesByLabel.get('water.frame.baked-samples')).toBe(1);
    expect(writesByLabel.get('water.frame.body-data')).toBe(3);
    framePool.dispose(poolAssets);
  });
});

describe('Water Underwater Post-Process Feature (Authoritative WATER_UNDERWATER_WGSL & Lazy MSAA)', () => {
  it('consumes WATER_UNDERWATER_WGSL & WATER_UNDERWATER_MSAA_WGSL directly from @forgeax/engine-shader with A12 wave focus & Reverse-Z safety', () => {
    expect(WATER_UNDERWATER_SHADER_AUTHORITY).toBe('forgeax_material::water_underwater');
    expect(WATER_UNDERWATER_WGSL).toContain('var t_depth: texture_depth_2d;');
    expect(WATER_UNDERWATER_WGSL).not.toContain('texture_depth_multisampled_2d');
    expect(WATER_UNDERWATER_WGSL).toContain('fn waterlineRampIntegral(');
    expect(WATER_UNDERWATER_WGSL).toContain('fn waterlineBandCoverage(');
    expect(WATER_UNDERWATER_WGSL).toContain('fn reconstruct_world_safe(');
    expect(WATER_UNDERWATER_WGSL).toContain('max(raw_depth, 0.00001)');
    expect(WATER_UNDERWATER_WGSL).toContain('fn eval_wave_focus(');

    expect(WATER_UNDERWATER_MSAA_WGSL).toContain('var t_depth: texture_depth_multisampled_2d;');
  });

  it('defers MSAA depth shader compilation, reads targets.resolvedDepth, and respects targets.hdrFormat', () => {
    const { assets, shaders } = createMockKernelAssets();
    const handle = createWaterAdvancedKernelFeature(assets, {
      hdrFormat: 'rgba16float',
      supportsMsaaDepth: true,
    }).unwrap();
    try {
      expect(shaders.some((s) => s.code.includes('texture_depth_multisampled_2d'))).toBe(false);
      expect(shaders).toHaveLength(1);
      expect(shaders[0]?.colorFormats).toEqual(['rgba16float']);

      const graph = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sceneColor = graph
        .createTexture('scene-color', { format: 'rgba32float', width: 16, height: 16 })
        .unwrap();
      const msaaDepth = graph
        .createTexture('scene-depth-msaa', {
          format: 'depth32float',
          width: 16,
          height: 16,
          sampleCount: 4,
        })
        .unwrap();
      const resolvedDepth = graph
        .createTexture('resolved-depth', { format: 'depth32float', width: 16, height: 16 })
        .unwrap();
      const rasterSpy = vi.spyOn(graph, 'addRasterPass');

      const targets = {
        sceneColor,
        sceneDepth: msaaDepth,
        resolvedDepth,
        currentColor: sceneColor,
        hdrFormat: 'rgba32float' as const,
        setCurrentColor: vi.fn(),
      };
      expect(handle.feature.install(graph, targets as never).ok).toBe(true);
      expect(shaders.some((s) => s.colorFormats?.[0] === 'rgba32float')).toBe(true);
      expect(shaders.some((s) => s.code.includes('texture_depth_multisampled_2d'))).toBe(false);

      const passDesc = rasterSpy.mock.calls[0]?.[1];
      const readTextures = (passDesc?.reads ?? []).map((r) =>
        typeof r === 'object' && 'texture' in r ? r.texture : r,
      );
      expect(readTextures).toContain(resolvedDepth);
      expect(readTextures).not.toContain(msaaDepth);

      const drawFullscreen = vi.fn();
      passDesc?.encode(
        { drawFullscreen } as never,
        { sampleCount: 4, supportsScene4Bgl: true } as unknown as KernelStandardPipelineFrame,
        {} as never,
      );
      expect(drawFullscreen).toHaveBeenCalledTimes(1);
      expect(shaders.some((s) => s.code.includes('texture_depth_multisampled_2d'))).toBe(false);

      const graphMsaa = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const color2 = graphMsaa
        .createTexture('scene-color-2', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap();
      const depth2 = graphMsaa
        .createTexture('scene-depth-2', {
          format: 'depth32float',
          width: 16,
          height: 16,
          sampleCount: 4,
        })
        .unwrap();
      const rasterSpy2 = vi.spyOn(graphMsaa, 'addRasterPass');
      expect(
        handle.feature.install(graphMsaa, {
          sceneColor: color2,
          sceneDepth: depth2,
          currentColor: color2,
          hdrFormat: 'rgba16float',
          setCurrentColor: vi.fn(),
        } as never).ok,
      ).toBe(true);
      rasterSpy2.mock.calls[0]?.[1]?.encode(
        { drawFullscreen } as never,
        { sampleCount: 4, supportsScene4Bgl: true } as unknown as KernelStandardPipelineFrame,
        {} as never,
      );
      expect(shaders.some((s) => s.code.includes('texture_depth_multisampled_2d'))).toBe(true);
    } finally {
      handle.dispose();
    }
  });

  it('never compiles texture_depth_multisampled_2d when supportsMsaaDepth is false (WebGL2)', () => {
    const { assets, shaders } = createMockKernelAssets();
    const handle = createWaterAdvancedKernelFeature(assets, {
      supportsMsaaDepth: false,
    }).unwrap();
    try {
      const graph = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const color = graph
        .createTexture('scene-color', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap();
      const depth = graph
        .createTexture('scene-depth', { format: 'depth32float', width: 16, height: 16 })
        .unwrap();
      const rasterSpy = vi.spyOn(graph, 'addRasterPass');
      expect(
        handle.feature.install(graph, {
          sceneColor: color,
          sceneDepth: depth,
          currentColor: color,
          setCurrentColor: vi.fn(),
        } as never).ok,
      ).toBe(true);
      rasterSpy.mock.calls[0]?.[1]?.encode(
        { drawFullscreen: vi.fn() } as never,
        { sampleCount: 4, supportsScene4Bgl: false } as unknown as KernelStandardPipelineFrame,
        {} as never,
      );
      expect(shaders.some((s) => s.code.includes('texture_depth_multisampled_2d'))).toBe(false);
    } finally {
      handle.dispose();
    }
  });
});
