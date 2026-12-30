import { createWorldContext, World } from '@forgeax/engine-ecs';
import { mat4, quat } from '@forgeax/engine-math';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import { definePackageId } from '@forgeax/engine-pack/source';
import type { Plugin } from '@forgeax/engine-plugin';
import { Camera, DirectionalLight } from '@forgeax/engine-render';
import type { KernelSurfaceSubsystemHost } from '@forgeax/engine-render/kernel';
import {
  type BufferId,
  type KernelAssetApi,
  type KernelGraphFrameResources,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { scenePlugin, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { testAssets } from '../../../../runtime/src/__tests__/helpers/runtime-assets.js';
import { WATER_CONTENT_TEXTURE_BINDINGS, WaterContent } from '../../content.js';
import { WaterBodyInstance, WaterZoneInstance } from '../../index.js';
import { createWaterMaterialAsset } from '../../material-family.js';
import { inspectWaterScene, waterScenePlugin } from '../../scene.js';
import { WATER_UNDERWATER_WGSL } from '../../shaders/embedded.js';
import { cookGerstnerWaveSet, getGerstnerWaveOffsetAtPosition } from '../../waves.js';
import { KernelWaterSystems } from '../kernel-water.js';
import { compileSingleLayerWaterProgramSet } from '../slw-material-lowering.js';
import {
  createWaterAdvancedKernelFeature,
  UNDERWATER_POST_PROCESS_DEFAULTS,
  WATER_ADVANCED_KERNEL_FEATURE,
  WATER_UNDERWATER_UNIFORM_BYTES,
  type WaterAdvancedKernelFeatureHandle,
} from '../water-advanced-feature.js';
import { EcsWaterSurfaceSync, extractPrimaryWaterCamera } from '../water-surface-sync.js';
import { WATER_MATERIAL_FRAME_LAYOUT, WaterKernelMaterialFramePool } from '../wave-material.js';
import { publishStage2WaterPack, toRuntimeSlwMaterialAsset } from './water-host.fixture.js';

function createMockKernelAssets() {
  let nextId = 1;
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
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };
  return assets;
}

function createMockWaterHost(assets: KernelAssetApi) {
  const registeredFeatures = new Map<string, unknown>();
  const enabledFeatures = new Map<string, boolean>();
  const host: KernelSurfaceSubsystemHost = {
    assets,
    source: {
      disposed: false,
      registerCustomShader: () => ok(undefined),
      unregisterCustomShader: () => ok(undefined),
      registerCustomProgram: () => ok(undefined),
      unregisterCustomProgram: () => {},
      ensureMesh: () => ok(undefined),
      removeMesh: () => ok(undefined),
      ensureMaterial: () => ok(undefined),
      ensureMaterialBindingInstance: () => ok(undefined),
      removeMaterial: () => ok(undefined),
      setEntityMaterialOverride: () => ok(undefined),
      clearEntityMaterialOverride: () => ok(undefined),
      supportsForwardExtras: true,
    } as never,
    capabilities: () =>
      ({
        backendKind: 'webgpu',
        rgba16floatRenderable: true,
        rgba32floatRenderable: true,
        compute: true,
        storageBuffer: true,
        storageTexture: true,
        indirectDrawing: true,
        depthTextureLoad: true,
        supportsMsaaDepth: true,
      }) as never,
    registerFeature: (result) => {
      if (!result.ok) return result;
      const val = result.value as { readonly featureName?: string; readonly name?: string };
      const key = val.featureName ?? val.name ?? 'unknown';
      registeredFeatures.set(key, result.value);
      return result;
    },
    setFeatureEnabled: (name, enabled) => {
      enabledFeatures.set(name, enabled);
    },
    opaqueDepthTexture: () => 999 as TextureId,
    assetTexture: () => undefined,
  };
  return { host, registeredFeatures, enabledFeatures };
}

function mkSplinePt(key: number, x: number, z: number, depthM = 8) {
  return {
    inputKey: key,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    widthM: 12,
    depthM,
    velocityMPerSec: 0,
    audioIntensity: 0,
  };
}

// Keep unused imports referenced when earlier commits have fewer tests
void [
  mat4,
  quat,
  DirectionalLight,
  WATER_CONTENT_TEXTURE_BINDINGS,
  createWaterMaterialAsset,
  compileSingleLayerWaterProgramSet,
  createWaterAdvancedKernelFeature,
  UNDERWATER_POST_PROCESS_DEFAULTS,
  WATER_ADVANCED_KERNEL_FEATURE,
  WATER_UNDERWATER_UNIFORM_BYTES,
  EcsWaterSurfaceSync,
  extractPrimaryWaterCamera,
  WATER_MATERIAL_FRAME_LAYOUT,
  WaterKernelMaterialFramePool,
];
type _UnusedTypes = [
  KernelGraphFrameResources,
  KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  WaterAdvancedKernelFeatureHandle,
];

describe('Underwater Wave 1 package-isolated parity unit invariants', () => {
  it('keeps cameraUnderwater strictly depthUnderwaterM > 0 while visualPpActive enables waterline post-process', async () => {
    const world = new World();
    const assets = testAssets(world);
    const provideAssets: Plugin = {
      name: 'test-uw-item2-assets',
      provide: 'assets',
      apply(ctx) {
        ctx.provide('assets', assets);
      },
    };
    const context = await createWorldContext(world, [
      provideAssets,
      scenePlugin(),
      waterScenePlugin(),
    ]);
    const kernelAssets = createMockKernelAssets();
    const { host } = createMockWaterHost(kernelAssets);
    const waterSystems = new KernelWaterSystems(host);

    try {
      const packageId = definePackageId('019a0000-0000-7000-8000-00000000a101');
      const slwGuid = '019a0000-0000-7000-8000-00000000a102';
      const slwMat = toRuntimeSlwMaterialAsset('ocean');
      const zoneGuid = AssetGuid.format(AssetGuid.derive(packageId, 'water/zone'));
      const waveGuid = AssetGuid.format(AssetGuid.derive(packageId, 'water/waves'));
      const { guidOf } = await publishStage2WaterPack(
        assets,
        packageId,
        {
          'water/zone': {
            kind: 'water-zone',
            extentM: { spanXM: 128, spanZM: 128 },
            tileSizeM: 16,
            tessellationFactor: 2,
            lodScale: 1,
            waterInfo: {
              resolution: { widthPx: 64, heightPx: 64 },
              format: 'rgba16f',
              blurRadius: 0,
              localTessellation: false,
            },
          },
          'water/waves': {
            kind: 'water-wave-set',
            waveSource: {
              kind: 'predefined',
              waves: [{ directionXZ: [1, 0], wavelengthM: 12, amplitudeM: 0.35, steepness: 0.2 }],
            },
            maxWaveHeightM: 0.35,
            timeSource: 'fixed-step',
          },
          'water/ocean_bound': {
            kind: 'water-body',
            type: 'ocean',
            zoneGuid,
            waveSetGuid: waveGuid,
            baseHeightM: 0,
            overlapPriority: 1,
            surfaceMaterialGuid: slwGuid,
            underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
            flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
            collision: {
              type: 'box',
              enabled: true,
              collisionHalfExtentsM: [64, 64],
              collisionHalfHeightM: 16,
              collisionGroups: 0x0002_ffff,
            },
            queryFootprint: [
              [24, 24],
              [28, 24],
              [28, 28],
              [24, 28],
            ],
            spline: {
              closed: true,
              points: [
                mkSplinePt(0, 24, 24),
                mkSplinePt(1, 28, 24),
                mkSplinePt(2, 28, 28),
                mkSplinePt(3, 24, 28),
              ],
            },
            oceanExtentM: [128, 128],
            fixedWaterDepthM: 10,
          },
        },
        [{ guid: slwGuid, asset: slwMat }],
      );

      const zoneHandle = (await assets.load(zoneGuid, 'water-zone')).unwrap();
      const bodyHandle = (await assets.load(guidOf('water/ocean_bound'), 'water-body')).unwrap();

      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      const camEntity = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0.4, 0]) } },
          { component: Camera, data: { fov: Math.PI / 3, near: 0.1, far: 1000, aspect: 0 } },
        )
        .unwrap();

      const stepFrame = (frameNumber: number, camY: number) => {
        world.set(camEntity, Transform, { pos: new Float32Array([0, camY, 0]) }).unwrap();
        world.update(1 / 60).unwrap();
        waterSystems.syncFeatures(world, {
          frameNumber,
          elapsedSeconds: 0,
          deltaSeconds: 1 / 60,
          displayView: 'main',
          cameraPosition: [0, camY, 0],
        });
        waterSystems.syncDraws(world, 0, [], []);
      };

      // +5 cm above +0.35 m wave crest (inside near-plane fudge box): postProcessActive=true, cameraUnderwater=false
      stepFrame(1, 0.4);
      expect(waterSystems.underwaterStatus.postProcessActive).toBe(true);
      expect(waterSystems.underwaterStatus.featureActive).toBe(true);
      expect(waterSystems.underwaterStatus.cameraUnderwater).toBe(false);
      expect(
        inspectWaterScene(world, { viewId: 'main', kernelWater: waterSystems }).underwater
          .cameraSubmerged,
      ).toBe(false);

      // Dry air above tolerance (+0.85 m): all false
      stepFrame(2, 0.85);
      expect(waterSystems.underwaterStatus.cameraUnderwater).toBe(false);
      expect(waterSystems.underwaterStatus.postProcessActive).toBe(false);

      // Submerged (-1.20 m): cameraUnderwater=true
      stepFrame(3, -1.2);
      expect(waterSystems.underwaterStatus.cameraUnderwater).toBe(true);
      expect(waterSystems.underwaterStatus.postProcessActive).toBe(true);
      expect(
        inspectWaterScene(world, { viewId: 'main', kernelWater: waterSystems }).underwater
          .cameraSubmerged,
      ).toBe(true);
    } finally {
      waterSystems.dispose();
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('packs scaled render-target sceneExtent and sceneScale into viewportRectPx while preserving 0.10 m nearPlaneM', () => {
    const assets = createMockKernelAssets();
    const handle = createWaterAdvancedKernelFeature(assets, {
      hdrFormat: 'rgba16float',
      supportsMsaaDepth: true,
    }).unwrap();

    try {
      let capturedPrepare:
        | ((frame: KernelStandardPipelineFrame, res: KernelGraphFrameResources) => void)
        | undefined;
      const mockBuilder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame> = {
        createTexture: (name, desc) =>
          ok({
            kind: 'graph-texture',
            id: 1,
            name,
            origin: 'transient',
            format: desc.format,
          } as never),
        view: (tex) => tex as never,
        addRasterPass: (_name, spec) => {
          capturedPrepare = spec.prepare;
          return ok(undefined);
        },
      } as never;

      expect(
        (() => {
          const scaledSceneColor = { id: 1, format: 'rgba16float' };
          return handle.feature.install(mockBuilder, {
            sceneColor: scaledSceneColor,
            sceneDepth: { id: 2, format: 'depth32float' },
            currentColor: scaledSceneColor,
            sceneExtent: { width: 854, height: 480 },
          } as never).ok;
        })(),
      ).toBe(true);

      const writtenUniforms: Float32Array[] = [];
      const mockRes: KernelGraphFrameResources = {
        writeUniform: (bytes) => {
          if (bytes.byteLength === WATER_UNDERWATER_UNIFORM_BYTES) {
            writtenUniforms.push(
              new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + 256)),
            );
          }
          return { buffer: 1 as BufferId, offset: 0, length: bytes.byteLength };
        },
        beginBindingSet: () => ({
          bindUniformSlice: () => {},
          bindTexture: () => {},
          bindBuffer: () => {},
          build: () => ok(1 as never),
          finish: () => 1 as never,
        }),
        bindTexture: () => {},
        finishBindingSet: () => ok(1 as never),
      } as never;

      handle.setParams({
        active: true,
        cameraUnderwater: true,
        waterLevelM: 0,
      });

      const viewProj = mat4.create();
      mat4.perspectiveReverseZ(viewProj, Math.PI / 3, 16 / 9, 0.01, 1000);
      capturedPrepare?.(
        {
          width: 1280,
          height: 720,
          preExposure: 1.25,
          camera: { position: [1, -2, 3], near: 0.01, far: 1000, viewProj },
        } as never,
        mockRes,
      );

      expect(writtenUniforms).toHaveLength(1);
      expect(writtenUniforms[0]?.[19]).toBeCloseTo(UNDERWATER_POST_PROCESS_DEFAULTS.nearPlaneM, 6);
      expect(Array.from(writtenUniforms[0]?.slice(20, 24) ?? [])).toEqual([0, 0, 854, 480]);

      // Verify sceneScale < 1.0 + sub-viewport proportional scaling
      let scalePrepare:
        | ((frame: KernelStandardPipelineFrame, res: KernelGraphFrameResources) => void)
        | undefined;
      expect(
        handle.feature.install(
          {
            ...mockBuilder,
            addRasterPass: (_name, spec) => {
              scalePrepare = spec.prepare;
              return ok(undefined);
            },
          } as never,
          {
            sceneColor: { format: 'rgba16float' },
            sceneDepth: { format: 'depth32float' },
            sceneScale: 0.5,
          } as never,
        ).ok,
      ).toBe(true);
      writtenUniforms.length = 0;
      scalePrepare?.(
        {
          width: 1280,
          height: 720,
          camera: {
            position: [0, -1, 0],
            near: 0.25,
            far: 500,
            viewProj,
            viewport: [100, 40, 600, 400],
          },
        } as never,
        mockRes,
      );
      expect(Array.from(writtenUniforms[0]?.slice(20, 24) ?? [])).toEqual([50, 20, 300, 200]);
    } finally {
      handle.dispose();
    }
  });

  it('suppresses above-water planar reflection on !is_front backfaces while preserving R13-P0-01 and R29-05', () => {
    const mat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const programs = compileSingleLayerWaterProgramSet({
      asset: mat,
      vertexMode: 'quadtree',
    });

    const fragSsboCount = WATER_MATERIAL_FRAME_LAYOUT.filter(
      (entry) =>
        entry.kind === 'read-only-storage' &&
        (entry.visibility === 'fragment' || entry.visibility === 'vertex-fragment'),
    ).length;
    expect(fragSsboCount).toBeLessThanOrEqual(3);

    for (const wgsl of [
      programs.forwardWgsl,
      programs.deferredFullWgsl,
      programs.deferredCompactWgsl,
    ]) {
      expect(wgsl).not.toContain('if (is_front && u_planar_reflection.capture.x != 0.0)');
      expect(wgsl).toContain('if (u_planar_reflection.capture.x != 0.0)');
      expect(wgsl).toContain(') * prFade,\n    isFront,');
      expect(wgsl).not.toContain('kernel_trace_inline_ssr');
    }

    for (const defWgsl of [programs.deferredFullWgsl, programs.deferredCompactWgsl]) {
      expect(defWgsl).toContain('let pr = select(vec4<f32>(0.0), ctx.planarRefl, ctx.isFront);');
    }
  });

  it('derives underwater sun direction from Transform pose rotation when DirectionalLight.direction is omitted', async () => {
    const world = new World();
    const assets = testAssets(world);
    const provideAssets: Plugin = {
      name: 'test-uw-newa2-assets',
      provide: 'assets',
      apply(ctx) {
        ctx.provide('assets', assets);
      },
    };
    const context = await createWorldContext(world, [
      provideAssets,
      scenePlugin(),
      waterScenePlugin(),
    ]);
    const kernelAssets = createMockKernelAssets();
    const { host, registeredFeatures } = createMockWaterHost(kernelAssets);
    const waterSystems = new KernelWaterSystems(host);

    try {
      const packageId = definePackageId('019a0000-0000-7000-8000-00000000a201');
      const slwGuid = '019a0000-0000-7000-8000-00000000a202';
      const slwMat = toRuntimeSlwMaterialAsset('ocean');
      const zoneGuid = AssetGuid.format(AssetGuid.derive(packageId, 'water/zone'));
      const waveGuid = AssetGuid.format(AssetGuid.derive(packageId, 'water/waves'));
      const { guidOf } = await publishStage2WaterPack(
        assets,
        packageId,
        {
          'water/zone': {
            kind: 'water-zone',
            extentM: { spanXM: 128, spanZM: 128 },
            tileSizeM: 16,
            tessellationFactor: 2,
            lodScale: 1,
            waterInfo: {
              resolution: { widthPx: 64, heightPx: 64 },
              format: 'rgba16f',
              blurRadius: 0,
              localTessellation: false,
            },
          },
          'water/waves': {
            kind: 'water-wave-set',
            waveSource: { kind: 'predefined', waves: [] },
            maxWaveHeightM: 0,
            timeSource: 'fixed-step',
          },
          'water/ocean_bound': {
            kind: 'water-body',
            type: 'ocean',
            zoneGuid,
            waveSetGuid: waveGuid,
            baseHeightM: 0,
            overlapPriority: 1,
            surfaceMaterialGuid: slwGuid,
            underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
            flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
            collision: {
              type: 'box',
              enabled: true,
              collisionHalfExtentsM: [64, 64],
              collisionHalfHeightM: 16,
              collisionGroups: 0x0002_ffff,
            },
            queryFootprint: [
              [24, 24],
              [28, 24],
              [28, 28],
              [24, 28],
            ],
            spline: {
              closed: true,
              points: [
                mkSplinePt(0, 24, 24),
                mkSplinePt(1, 28, 24),
                mkSplinePt(2, 28, 28),
                mkSplinePt(3, 24, 28),
              ],
            },
            oceanExtentM: [128, 128],
            fixedWaterDepthM: 10,
          },
        },
        [{ guid: slwGuid, asset: slwMat }],
      );

      const zoneHandle = (await assets.load(zoneGuid, 'water-zone')).unwrap();
      const bodyHandle = (await assets.load(guidOf('water/ocean_bound'), 'water-body')).unwrap();
      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();

      const sunOrigin: [number, number, number] = [0, 10, 0];
      const sunTarget: [number, number, number] = [6, 2, -4];
      const sunQuat = quat.fromLookAt(quat.create(), sunOrigin, sunTarget, [0, 1, 0]);
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array(sunOrigin), quat: sunQuat } },
          {
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0, 0, 0]),
              color: new Float32Array([1, 0.95, 0.9]),
              intensity: 4.0,
            },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, -1.5, 0]) } },
          { component: Camera, data: { fov: Math.PI / 3, near: 0.1, far: 1000, aspect: 0 } },
        )
        .unwrap();

      world.update(1 / 60).unwrap();
      waterSystems.syncFeatures(world, {
        frameNumber: 1,
        elapsedSeconds: 0,
        deltaSeconds: 1 / 60,
        displayView: 'main',
        cameraPosition: [0, -1.5, 0],
      });
      waterSystems.syncDraws(world, 0, [], []);

      const advFeature = registeredFeatures.get(WATER_ADVANCED_KERNEL_FEATURE) as
        | WaterAdvancedKernelFeatureHandle
        | undefined;
      const params = advFeature?.getParams();
      const dx = sunTarget[0] - sunOrigin[0];
      const dy = sunTarget[1] - sunOrigin[1];
      const dz = sunTarget[2] - sunOrigin[2];
      const dLen = Math.hypot(dx, dy, dz);
      expect(params?.sunDirection?.[0]).toBeCloseTo(-dx / dLen, 4);
      expect(params?.sunDirection?.[1]).toBeCloseTo(-dy / dLen, 4);
      expect(params?.sunDirection?.[2]).toBeCloseTo(-dz / dLen, 4);
    } finally {
      waterSystems.dispose();
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('computes real viewport aspect from lastOpaqueWidth / lastOpaqueHeight when Camera.aspect is zero', async () => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin()]);
    const assets = createMockKernelAssets();
    const { host } = createMockWaterHost(assets);
    const framePool = new WaterKernelMaterialFramePool();
    const sync = new EcsWaterSurfaceSync({
      host,
      framePool,
      publishedWaterInfo: () => undefined,
      activeFluidDescriptor: () => undefined,
      oceanOutput: () => undefined,
      ensureProceduralBakeFeature: () =>
        ({ ok: false, error: { code: 'disabled', message: '' } }) as never,
    });

    try {
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 4, 10]) } },
          { component: Camera, data: { fov: Math.PI / 2, near: 0.2, far: 500, aspect: 0 } },
        )
        .unwrap();
      world.update(1 / 60).unwrap();

      const defaultExtract = extractPrimaryWaterCamera(world, [0, 4, 10]);
      const halfH = 0.2 * Math.tan(Math.PI / 4);
      expect(defaultExtract.nearPlaneCornerDistanceM).toBeCloseTo(
        Math.hypot(halfH * (16 / 9), halfH),
        6,
      );

      sync.syncOpaqueDepth(2520, 1080);
      sync.beginFrameView(world, 'main', [0, 4, 10]);
      expect(sync.primaryCamera.nearPlaneCornerDistanceM).toBeCloseTo(
        Math.hypot(halfH * (2520 / 1080), halfH),
        6,
      );

      sync.syncOpaqueDepth(720, 1280);
      sync.beginFrameView(world, 'main', [0, 4, 10]);
      expect(sync.primaryCamera.nearPlaneCornerDistanceM).toBeCloseTo(
        Math.hypot(halfH * (720 / 1280), halfH),
        6,
      );
      expect(sync.primaryCamera.nearPlaneCornerDistanceM).toBeLessThan(
        defaultExtract.nearPlaneCornerDistanceM,
      );

      const orthoWorld = new World();
      const orthoCtx = await createWorldContext(orthoWorld, [scenePlugin()], assets);
      try {
        orthoWorld
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 4, 10]) } },
            {
              component: Camera,
              data: {
                projection: 1,
                near: 0.5,
                far: 200,
                left: -3,
                right: 4,
                bottom: -2,
                top: 3,
              },
            },
          )
          .unwrap();
        orthoWorld.update(1 / 60).unwrap();
        const orthoExtract = extractPrimaryWaterCamera(orthoWorld, [0, 4, 10]);
        expect(orthoExtract.nearPlaneCornerDistanceM).toBeCloseTo(Math.hypot(4, 3), 6);
      } finally {
        await orthoCtx.fiber.dispose();
      }
    } finally {
      sync.dispose(world);
      framePool.dispose(assets);
      await context.fiber.dispose();
    }
  });
  it('gates upward planar surface-exit clamp strictly on open-sky misses or exitViewZM <= hwNearViewZM without magic multipliers or extra bindings', () => {
    expect(WATER_UNDERWATER_WGSL).not.toContain('nearClipTol');
    expect(WATER_UNDERWATER_WGSL).not.toContain('airEntryViewZM');
    expect(WATER_UNDERWATER_WGSL).not.toContain('cappedDistM = 0.0');
    expect(WATER_UNDERWATER_WGSL).toContain('exitViewZM <= hwNearViewZM');
    expect(WATER_UNDERWATER_WGSL).not.toContain('@binding(7)');
  });
  it('uses 1.0x unscaled viewportRectPx and unjitteredViewProj on offscreen post-upscale targets and aligns CPU/GPU wave steepnessFade', () => {
    const assets = createMockKernelAssets();
    const handle = createWaterAdvancedKernelFeature(assets, {
      hdrFormat: 'rgba16float',
      supportsMsaaDepth: true,
    }).unwrap();

    try {
      let createdDesc: Record<string, unknown> | undefined;
      let capturedPrepare:
        | ((frame: KernelStandardPipelineFrame, res: KernelGraphFrameResources) => void)
        | undefined;
      const mockBuilder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame> = {
        createTexture: (name, desc) => {
          createdDesc = desc as unknown as Record<string, unknown>;
          return ok({
            kind: 'graph-texture',
            id: 99,
            name,
            origin: 'transient',
            format: desc.format,
          } as never);
        },
        view: (tex) => tex as never,
        addRasterPass: (_name, spec) => {
          capturedPrepare = spec.prepare;
          return ok(undefined);
        },
      } as never;

      const scaledSceneColor = { id: 1, format: 'rgba16float' };
      const postUpscaleLdrColor = { id: 7, format: 'rgba8unorm' };
      expect(
        handle.feature.install(mockBuilder, {
          sceneColor: scaledSceneColor,
          currentColor: postUpscaleLdrColor,
          sceneDepth: { id: 2, format: 'depth32float' },
          sceneExtent: { width: 960, height: 540 },
          sceneScale: 0.75,
        } as never).ok,
      ).toBe(true);

      expect(createdDesc?.width).toBeUndefined();
      expect(createdDesc?.height).toBeUndefined();
      expect(createdDesc?.scale).toBeUndefined();

      const writtenUniforms: Float32Array[] = [];
      const mockRes: KernelGraphFrameResources = {
        writeUniform: (bytes) => {
          if (bytes.byteLength === WATER_UNDERWATER_UNIFORM_BYTES) {
            writtenUniforms.push(
              new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + 256)),
            );
          }
          return { buffer: 1 as BufferId, offset: 0, length: bytes.byteLength };
        },
        beginBindingSet: () => ({
          bindUniformSlice: () => {},
          bindTexture: () => {},
          bindBuffer: () => {},
          build: () => ok(1 as never),
          finish: () => 1 as never,
        }),
        bindTexture: () => {},
        finishBindingSet: () => ok(1 as never),
      } as never;

      handle.setParams({ active: true, cameraUnderwater: true, baseWaterLevelM: 0 });

      const unjitteredViewProj = mat4.create();
      mat4.perspectiveReverseZ(unjitteredViewProj, Math.PI / 3, 16 / 9, 0.1, 1000);
      const jitteredViewProj = new Float32Array(unjitteredViewProj);
      jitteredViewProj[8] += 0.125;
      jitteredViewProj[9] -= 0.095;

      capturedPrepare?.(
        {
          width: 1280,
          height: 720,
          camera: {
            position: [0, -0.5, 0],
            near: 0.1,
            far: 1000,
            viewProj: jitteredViewProj,
            unjitteredViewProj,
          },
        } as never,
        mockRes,
      );

      expect(writtenUniforms).toHaveLength(1);
      expect(Array.from(writtenUniforms[0]?.slice(20, 24) ?? [])).toEqual([0, 0, 1280, 720]);

      const expectedInv = mat4.create();
      mat4.invert(expectedInv, unjitteredViewProj);
      for (let i = 0; i < 16; i++) {
        expect(writtenUniforms[0]?.[i]).toBeCloseTo(expectedInv[i] ?? 0, 5);
      }

      // Verify CPU vs GPU Gerstner steepnessFade parity and Z-only meniscus evaluation
      const cooked = cookGerstnerWaveSet({
        kind: 'water-wave-set',
        version: 1,
        waves: [
          {
            directionXZ: [1, 0],
            wavelengthM: 10,
            amplitudeM: 0.1,
            steepness: 0.4,
            phaseOffsetRad: 0,
          },
        ] as never,
        maxWaveHeightM: 0.1,
        timeSource: 'scene-clock',
      });
      const wave = cooked.waves[0];
      expect(wave).toBeDefined();
      if (wave !== undefined) {
        const sample = getGerstnerWaveOffsetAtPosition(wave, [0, 0], 0, false);
        expect(sample.normalContributionYUp[1]).toBe(0);
      }
      expect(WATER_UNDERWATER_WGSL).not.toContain('wpoXZ');
    } finally {
      handle.dispose();
    }
  });
  it('computes ViewToNearPlaneCornerDistance strictly from hardware camera.near and always binds selectedRecord waterBodyIndex', async () => {
    const emptyWorld = new World();
    expect(extractPrimaryWaterCamera(emptyWorld, [0, 2, 0]).nearPlaneCornerDistanceM).toBeCloseTo(
      0.25,
      6,
    );

    const world = new World();
    const assets = testAssets(world);
    const context = await createWorldContext(world, [scenePlugin()], assets);
    try {
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 1, 0]) } },
          { component: Camera, data: { fov: Math.PI / 2, near: 0.02, far: 500, aspect: 16 / 9 } },
        )
        .unwrap();
      world.update(1 / 60).unwrap();

      const extracted = extractPrimaryWaterCamera(world, [0, 1, 0]);
      const expectedHalfH = 0.02 * Math.tan(Math.PI / 4);
      expect(extracted.nearPlaneCornerDistanceM).toBeCloseTo(
        Math.hypot(expectedHalfH * (16 / 9), expectedHalfH),
        6,
      );
    } finally {
      await context.fiber.dispose();
    }

    const { kernelWater } = await import('../kernel-water.js');
    const sys = kernelWater({
      supportsScene4Bgl: true,
      assets: createMockKernelAssets(),
      capabilities: () => ({
        supportsCompute: true,
        supportsStorageTexture: true,
        supportsMsaaDepth: true,
        rgba32floatRenderable: true,
        rgba16floatRenderable: true,
      }),
      registerFeature: (r: unknown) => r,
      setFeatureEnabled: () => true,
      assetTexture: () => undefined,
      registerSurfaceModel: () => () => {},
    } as never) as unknown as {
      surfaceSync: { resolvedBody: (guid: string) => unknown };
      framePool: { getBodyDataBufferId: () => undefined; getWaveDataBufferId: () => undefined };
      buildUnderwaterRuntimeParams: (
        w: World,
        sel: unknown,
        overlapped: readonly string[],
        zone: undefined,
        pp: { materialGuid: string; blendWeight: number },
        t: number,
      ) => {
        waterBodyIndex?: number;
        baseWaterLevelM?: number;
        bodyBoundsXZ?: readonly [number, number, number, number];
      };
    };

    const riverRec = {
      guid: 'river-main',
      entityHandle: undefined,
      rendered: true,
      bodyRenderIndex: 1,
      constantSurfaceYM: 10.1,
      constantDepthM: 2.0,
      worldBoundsM: { minM: [-5, 8, -20], maxM: [5, 11, 5] },
      asset: {
        type: 'river',
        overlapPriority: 5,
        surfaceMaterialGuid: 'mat-river',
        riverToLakeTransitionMaterialGuid: 'mat-trans',
      },
    };
    const lakeRec = {
      guid: 'lake-target',
      entityHandle: undefined,
      rendered: true,
      bodyRenderIndex: 2,
      constantSurfaceYM: 10.0,
      constantDepthM: 8.0,
      worldBoundsM: { minM: [-40, 2, 0], maxM: [40, 11, 80] },
      asset: {
        type: 'lake',
        overlapPriority: 1,
        surfaceMaterialGuid: 'mat-lake',
        targetWaveMaskDepthM: 16.0,
      },
    };
    sys.surfaceSync.resolvedBody = (guid: string) =>
      guid === 'river-main' ? riverRec : guid === 'lake-target' ? lakeRec : undefined;

    const params = sys.buildUnderwaterRuntimeParams(
      emptyWorld,
      riverRec,
      undefined,
      { materialGuid: 'mat-uw', blendWeight: 1.0 },
      2.0,
    );
    expect(params.waterBodyIndex).toBe(1);
    expect(params.baseWaterLevelM).toBe(10.1);
    expect(params.bodyBoundsXZ).toEqual([-5, -20, 5, 5]);
  });

  it('retains < 50 cm Deferred PlanarReflection without _slw_shore_opa hole, un-premultiplies _slw_pr.rgb, preserves !is_front suppression, and forwards FarMesh staticSwitches', async () => {
    const { createFarMeshWaterMaterialAsset } = await import('../../material-family.js');
    const farAsset = createFarMeshWaterMaterialAsset(
      WATER_CONTENT_TEXTURE_BINDINGS,
      { waterRoughness: 0.035 },
      { waterOceanPatch: true, waterFluidSimulation: false },
    );
    expect(farAsset.staticSwitches).toEqual({
      waterBakedSimulation: false,
      waterOceanPatch: true,
      waterFluidSimulation: false,
    });

    const programs = compileSingleLayerWaterProgramSet({ asset: farAsset });
    for (const defWgsl of [
      programs.deferredFullWgsl,
      programs.deferredCompactWgsl,
      programs.deferredFullTemporalWgsl,
      programs.deferredCompactTemporalWgsl,
    ]) {
      expect(defWgsl).toContain('let pr = select(vec4<f32>(0.0), ctx.planarRefl, ctx.isFront);');
      expect(defWgsl).toContain('let prRad = planarRefl.rgb / max(planarRefl.a, 1e-3);');
      expect(defWgsl).toContain('* (clamp(coverage, 0.0, 1.0) * prCov)');
      expect(defWgsl).not.toContain('_slw_shore_opa');
    }
  });

  it('preserves underwater TIR scattering/absorption outside Snell window, emits deep-water TIR volume radiance, and clamps above-water forward SLW env lookup to horizon', async () => {
    const { WATER_SURFACE_WGSL } = await import('../../shaders/embedded.js');
    expect(WATER_SURFACE_WGSL).toContain('undersideScattering = baseScattering * backTir;');
    expect(WATER_SURFACE_WGSL).toContain('undersideAbsorption = baseAbsorption * backTir;');

    const oceanAsset = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const programs = compileSingleLayerWaterProgramSet({
      asset: oceanAsset,
      vertexMode: 'quadtree',
    });

    // Both Forward and Deferred SLW must evaluate deep-water TIR asymptotic radiance outside Snell window.
    for (const wgsl of [
      programs.forwardWgsl,
      programs.deferredFullWgsl,
      programs.deferredCompactWgsl,
      programs.deferredFullTemporalWgsl,
      programs.deferredCompactTemporalWgsl,
    ]) {
      expect(wgsl).toContain('if ((*sm).camUnder) {');
      expect(wgsl).toContain('let tir = clamp((*sm).opa - (*sm).surf.foam, 0.0, 1.0);');
      expect(wgsl).toContain('((tirSky * 0.25 + tirSun) * tirAlbedo)');
    }

    // Forward SLW must clamp above-water grazing wave back-slope env lookup to horizon sky (y >= 0.015)
    // via the macro-driven ShadingModel reflection direction contract.
    expect(programs.forwardWgsl).toContain(
      'let _sm_env_r = shadingModelAdjustEnvReflectionDir(r_dir_rot, n);',
    );
    expect(programs.forwardWgsl).toContain(
      'normalize(vec3<f32>(rDirRot.x, max(rDirRot.y, 0.015), rDirRot.z))',
    );
    expect(programs.forwardWgsl).toContain('n.y > 0.0 && rDirRot.y < 0.015');
    expect(programs.forwardWgsl).toContain(
      'var env_rad = textureSampleLevel(t_env_cube, s_env_cube, _sm_env_r, spec_mip).rgb * ibl_scale * _env_tint;',
    );
  });
});
