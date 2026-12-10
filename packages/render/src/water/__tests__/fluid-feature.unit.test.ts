import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { Time, World } from '@forgeax/engine-ecs';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { type PhysicsBodyDynamics, PhysicsWorldResource } from '@forgeax/engine-physics';
import {
  type BufferId,
  FrameRecorder,
  type KernelAssetApi,
  type KernelCullSummary,
  type KernelOwnedAssetApi,
  KernelRenderGraphBuilder,
  type RenderKernelExecutionTarget,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { rhi } from '@forgeax/engine-rhi-debug/null-adapter';
import { ok } from '@forgeax/engine-types';
import {
  buildWaterPackOutputs,
  cookWaterAsset,
  prepareWaterFluidFrame,
  WATER_BUOYANCY_RESOURCE,
  WATER_SYSTEM_RESOURCE,
  WATER_VISUAL_CONTACTS_RESOURCE,
  type WaterBuoyancyStep,
  type WaterDependencySnapshot,
  type WaterFluidRecipe,
  WaterSystem,
  waterBodyOwnerKey,
} from '@forgeax/engine-water';
import { assert, expect, it, vi } from 'vitest';
import { publishRuntimeAssets } from '../../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import { createRenderPublisher } from '../../publication/publisher';
import { worldRenderResources } from '../../publication/resource-scope';
import { createSceneDataCatalog } from '../../temporal/scene-data-catalog';
import {
  createWaterFluidFeature,
  type WaterFluidFeatureFrame,
  waterFluidRenderFrame,
  waterFluidSimulationKey,
} from '../fluid-feature';
import { prepareWaterFluidFoamFrame, type WaterFluidFoamMaterial } from '../fluid-foam';
import { createWaterFluidKernelFeature } from '../fluid-graph';
import {
  createWaterFluidKernelFeature as createWaterFluidKernelSimFeature,
  resolveWaterFluidExecutionMode,
  WATER_FLUID_BAKE_RASTER_PASS,
  WATER_FLUID_PACK_RASTER_PASS,
  WATER_FLUID_RIPPLE_RASTER_PASS,
  WATER_FLUID_SHALLOW_RASTER_PASS,
} from '../fluid-kernel-feature';
import {
  createWaterInfoFeature,
  waterInfoFramePublicationForRenderer,
} from '../water-info-feature';

function createUnitTestKernel() {
  let nextId = 1;
  let nextFrameId = 1;
  const bufferLabels = new Map<BufferId, string>();
  const uploads = new Map<string, Float32Array>();
  const assets: KernelAssetApi & KernelOwnedAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: (desc) => {
      const id = nextId++ as BufferId;
      bufferLabels.set(id, desc.label ?? '');
      return ok(id);
    },
    writeBuffer: (id, _offset, bytes) => {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      uploads.set(
        bufferLabels.get(id) ?? '',
        new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4)),
      );
      return ok(undefined);
    },
    destroyBuffer: (id) => {
      bufferLabels.delete(id);
      return ok(undefined);
    },
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };
  const recorder = new FrameRecorder();
  const kernel: RenderKernelExecutionTarget & {
    readonly assets: KernelAssetApi & KernelOwnedAssetApi;
    readonly uploads: Map<string, Float32Array>;
    dispose(): void;
  } = {
    backendKind: 'rust-wgpu-wasm',
    supportsScene4Bgl: true,
    assets,
    uploads,
    beginFrame: () => {
      recorder.reset();
      return ok(recorder);
    },
    cull: () =>
      ok({
        visibleCount: 0,
        culledCount: 0,
        drawCalls: 0,
        visibleBoundsMin: [0, 0, 0],
        visibleBoundsMax: [0, 0, 0],
        visibleLights: [],
      } as KernelCullSummary),
    submitFrame: () =>
      ok({ frameId: nextFrameId++, status: 'submitted' as const, submittedCommands: 0 }),
    dispose() {
      bufferLabels.clear();
      uploads.clear();
    },
  };
  return kernel;
}

interface LocalFeatureHost {
  readonly features: readonly [ReturnType<typeof createWaterFluidFeature>];
  lastData: WaterFluidFeatureFrame | undefined;
  run(
    views: readonly {
      readonly identity: string;
      readonly render: boolean;
      readonly world: World;
      readonly frameNumber: number;
      readonly generation: number;
      readonly caps: ReturnType<typeof rhi.requestAdapter> extends Promise<infer _>
        ? never
        : unknown;
    }[],
  ): {
    readonly frame: {
      readonly errors: readonly unknown[];
      readonly preparationPending: boolean;
      readonly preparationPendingReason: unknown;
    };
  };
  submit(): void;
  abort(): void;
  dispose(): void;
}

function createLocalFluidHost(
  feature: ReturnType<typeof createWaterFluidFeature>,
): LocalFeatureHost {
  let lastData: WaterFluidFeatureFrame | undefined;
  return {
    features: [feature],
    get lastData() {
      return lastData;
    },
    set lastData(v) {
      lastData = v;
    },
    run(views) {
      const first = views[0];
      if (first === undefined) throw new Error('Missing view');
      const errors: unknown[] = [];
      const extracted = feature.extract({
        world: first.world,
        frameNumber: first.frameNumber,
        views: views.map((v) => ({
          identity: v.identity,
          render: v.render,
          frame: {
            frameNumber: v.frameNumber,
            view: {
              identity: v.identity,
              width: 16,
              height: 16,
              cameraRevision: 0,
              deviceGeneration: 0,
              cameraPosition: [0, 3, 0] as const,
            },
          },
        })),
      });
      if (!extracted.ok) {
        errors.push(extracted.error);
        return {
          frame: { errors, preparationPending: false, preparationPendingReason: undefined },
        };
      }
      lastData = extracted.value;
      const planned = feature.plan(extracted.value, {
        frame: { frameNumber: first.frameNumber },
        generation: first.generation,
        deviceGeneration: 0,
        caps: first.caps as never,
        views: views.map((v) => ({
          identity: v.identity,
          render: v.render,
          frame: { frameNumber: v.frameNumber },
          targets: [],
          sceneData: createSceneDataCatalog({
            featureIdentity: feature.identity,
            viewIdentity: v.identity,
            generation: v.generation,
            planIdentity: 'fluid-host',
            rgba16floatRenderable: true,
          }),
        })),
      });
      if (!planned.ok) {
        errors.push(planned.error);
        return {
          frame: { errors, preparationPending: false, preparationPendingReason: undefined },
        };
      }
      const pending = planned.value.pendingSource;
      return {
        frame: {
          errors,
          preparationPending: pending !== undefined,
          preparationPendingReason:
            pending === undefined
              ? undefined
              : {
                  featureIdentity: feature.identity,
                  preparationStage: 'source-plan',
                  reason: pending.reason,
                  resource: pending.resource,
                },
        },
      };
    },
    submit() {
      if (lastData !== undefined) {
        feature.onFrameSubmitted?.(lastData);
        lastData = undefined;
      }
    },
    abort() {
      if (lastData !== undefined) {
        feature.onFrameAborted?.(lastData);
        lastData = undefined;
      }
    },
    dispose() {
      if (lastData !== undefined) {
        feature.onFrameAborted?.(lastData);
        lastData = undefined;
      }
      feature.dispose?.();
    },
  };
}

it('holds WaterInfo-dependent fluid impulses until the actual same-frame producer publishes a closure', async () => {
  const f = await fixture(
    { ...recipe(), terrainMode: 'water-info', foamEnabled: false },
    'fluid',
    false,
    true,
  );
  const info = createWaterInfoFeature();
  const fluid = createWaterFluidFeature({}, info);
  const view = {
    identity: 'main',
    render: true,
    frame: {
      frameNumber: 6,
      view: {
        identity: 'main',
        width: 16,
        height: 16,
        cameraRevision: 0,
        deviceGeneration: 0,
        cameraPosition: [0, 3, 0] as const,
      },
    },
  };
  const frame = 6;
  const scope = worldRenderResources(f.world);
  expect(scope.handleForGuid(recipe().impulseNoiseGuid)).toBeDefined();
  const noiseHandle = (await f.assets.load(recipe().impulseNoiseGuid, 'texture')).unwrap();
  const noiseAsset = f.assets.read(noiseHandle).unwrap();
  const noiseRevision = f.assets.revision(noiseHandle).unwrap();
  const planContext = {
    frame: { frameNumber: frame },
    generation: 0,
    deviceGeneration: 0,
    caps: f.device.caps,
    views: [
      {
        ...view,
        targets: [],
        sceneData: createSceneDataCatalog({
          featureIdentity: fluid.identity,
          viewIdentity: 'main',
          generation: 0,
          planIdentity: 'fluid-readiness',
          rgba16floatRenderable: true,
        }),
      },
    ],
  };
  const extractContext = {
    world: f.world,
    frameNumber: frame,
    views: [view],
    caps: f.device.caps,
  };
  const infoInput = info.extract(extractContext).unwrap();
  info.plan(infoInput, planContext).unwrap();
  const data = fluid
    .extract({
      world: f.world,
      frameNumber: frame,
      views: [view],
      referenceAssetVersion: (version) => {
        expect(version).toEqual({
          handle: noiseHandle,
          revision: noiseRevision,
          value: noiseAsset,
          contentRevision: noiseRevision,
        });
      },
    })
    .unwrap();
  expect(data.sourceBlockers).toEqual([]);
  try {
    expect(fluid.plan(data, planContext).unwrap()).toMatchObject({
      pendingSource: { resource: f.visibleGuid, reason: 'asset-dependency-pending' },
      work: [],
    });
    expect(waterFluidRenderFrame([fluid])).toBeUndefined();
    fluid.onFrameSubmitted?.(data);
    expect(f.system.fluid.inspect().fluid?.queuedImpulses).toBe(1);
    const publication = waterInfoFramePublicationForRenderer(info, 'main', frame, 0);
    assert(publication);
    // A missing/failed source has no live loading request. It must remain an
    // explicit error rather than being converted to pending presentation.
    const body = publication.waveBodies[0];
    assert(body);
    const key = waterBodyOwnerKey(
      f.world.identity,
      body.bodyGuid,
      body.bodyGeneration,
      body.zoneGeneration,
    );
    const availability = publication.waterInfoAvailability as Map<string, unknown>;
    for (const kind of ['missing', 'failed', 'incompatible'] as const) {
      availability.set(key, {
        kind,
        bodyGuid: body.bodyGuid,
        bodyGeneration: body.bodyGeneration,
        field: 'visibleMeshGuid',
        ...(kind === 'failed'
          ? { failure: { code: 'load-failed', expected: 'real mesh bytes', hint: 'repair source' } }
          : {}),
      });
      expect(fluid.plan(data, planContext).ok).toBe(false);
    }
    // Exact publication identity is required even when a retained producer
    // history exists for another frame, device or view.
    for (const context of [
      { ...planContext, frame: { frameNumber: frame + 1 } },
      { ...planContext, deviceGeneration: 1 },
      {
        ...planContext,
        views: [
          {
            ...view,
            ...planContext.views[0],
            identity: 'other',
            targets: [],
            sceneData: createSceneDataCatalog({
              featureIdentity: fluid.identity,
              viewIdentity: 'other',
              generation: 0,
              planIdentity: 'other-view',
              rgba16floatRenderable: true,
            }),
          },
        ],
      },
    ])
      expect(fluid.plan(data, context).ok).toBe(false);
    f.readyInfo();
    const recovered = info.extract(extractContext).unwrap();
    info.plan(recovered, planContext).unwrap();
    expect(recovered.views[0]?.publication.rows.get(key)?.bodyGeneration).toBe(body.bodyGeneration);
    expect(fluid.plan(data, planContext).unwrap().pendingSource).toBeUndefined();
    for (const entry of [
      { ...data.simulations[0], worldIdentity: 'another-world' },
      { ...data.simulations[0], worldIndex: 1 },
    ])
      expect(
        fluid.plan({ ...data, simulations: [entry] } as WaterFluidFeatureFrame, planContext).ok,
      ).toBe(false);
    fluid.plan(data, planContext).unwrap();
    const render = waterFluidRenderFrame([fluid]);
    assert(render);
    // Ready metadata alone cannot manufacture the physical shared texture.
    const kernel = createUnitTestKernel();
    const fluidKernel = createWaterFluidKernelFeature(kernel.assets);
    try {
      expect(
        fluidKernel.installIntoGraph(new KernelRenderGraphBuilder<undefined>(), {
          waterFluid: render,
          waterInfoPublication: recovered.views[0]?.publication,
        }).ok,
      ).toBe(false);
    } finally {
      fluidKernel.dispose();
      kernel.dispose();
    }
    expect(f.system.fluid.inspect().fluid?.queuedImpulses).toBe(1);
  } finally {
    f.dispose();
  }
});

it('records a direct impulse from its captured noise after the source snapshot is released', async () => {
  const f = await fixture({ ...recipe(), foamEnabled: false });
  f.readyInfo();
  f.change('valid');
  const kernel = createUnitTestKernel();
  const fluidKernel = createWaterFluidKernelFeature(kernel.assets);
  try {
    const impulse = {
      kind: 'direct' as const,
      positionM: [8, 0, 8] as const,
      radiusM: 1,
      heightDeltaM: -1,
      lifetimeSeconds: 0,
      foamStrength: 1,
    };
    f.system.fluid.enqueueImpulse('fluid', impulse).unwrap();
    const batch = f.run();
    expect(batch.frame.errors).toEqual([]);
    const render = waterFluidRenderFrame(f.host.features);
    assert(render);
    const source = render.simulations[0]?.impulseNoise;
    assert(source);
    const scope = worldRenderResources(f.world);
    expect(scope.assetRevision(source.handle)).toBe(source.revision);
    expect(scope.resolveAsset(source.handle, source.revision).ok).toBe(false);
    const noiseTexId = kernel.assets
      .createTexture({
        format: 18, // rgba8unorm-srgb
        width: 1,
        height: 1,
        usage: 0x04,
      })
      .unwrap();
    const uploaded: unknown[] = [];
    const builder = new KernelRenderGraphBuilder<undefined>();
    fluidKernel
      .installIntoGraph(builder, {
        waterFluid: render,
        waterInfoPublication: undefined,
        resolveImpulseNoise: (entry) => {
          const captured = entry.impulseNoise;
          assert(captured);
          uploaded.push({ handle: captured.handle, asset: captured.asset, owner: scope });
          return { textureId: noiseTexId, asset: captured.asset };
        },
      })
      .unwrap();
    builder.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();
    expect(uploaded).toEqual([{ handle: source.handle, asset: source.asset, owner: scope }]);
    expect(render.simulations[0]?.frame.impulses).toContainEqual(
      expect.objectContaining({ heightDeltaM: -1 }),
    );
  } finally {
    fluidKernel.dispose();
    kernel.dispose();
    f.dispose();
  }
});

it('allocates one bounded contact-event buffer regardless of the current event count', async () => {
  const material: WaterFluidFoamMaterial = {
    worldIdentity: 'world',
    bodyGuid: 'ocean',
    bodyGeneration: 1,
    materialHandle: 1,
    mapping: { kind: 'mapped', centerXZ: [0, 0], extentM: 16 },
  };
  const kernel = createUnitTestKernel();
  const fluidKernel = createWaterFluidKernelFeature(kernel.assets);
  try {
    for (const count of [0, 1, 5]) {
      const foam = prepareWaterFluidFoamFrame(
        {
          timeSeconds: 0,
          materials: [material],
          roots: [{ worldIdentity: 'world', rootEntity: 1, rootGeneration: 1 }],
          events: Array.from({ length: count }, (_, index) => ({
            worldIdentity: 'world',
            event: {
              sourcePhysicsStep: 1,
              queryTimeSeconds: 0,
              fixedDeltaSeconds: 1 / 60,
              rootEntity: 1,
              rootGeneration: 1,
              pontoonId: String(index),
              bodyGuid: 'ocean',
              bodyGeneration: 1,
              phase: 'wake' as const,
              positionM: [0, 0, 0] as const,
              forceN: [0, 1, 0] as const,
              contact: {
                kind: 'water-plane-intersection' as const,
                positionM: [0, 0, 0] as const,
                radiusM: 1,
                relativeVelocityMps: [1, 0, 0] as const,
              },
            },
          })),
        },
        { resolution: 16, decayPerSecond: 1, strengthPerMps: 1 },
        0,
        1,
      ).unwrap();
      assert(foam);
      const builder = new KernelRenderGraphBuilder<undefined>();
      fluidKernel
        .installIntoGraph(builder, {
          waterInfoPublication: undefined,
          waterFluid: {
            token: 'frame',
            simulations: [],
            waterInfoViewIdentity: undefined,
            frameNumber: 1,
            deviceGeneration: 0,
            contactFoam: foam,
            required: new Set(),
            encoded: new Set(),
          },
        })
        .unwrap();
      builder.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();
      expect(
        fluidKernel.inspectResources().buffers.get('water-fluid-contact-events')?.byteSize,
      ).toBe(4096 * 32);
    }
  } finally {
    fluidKernel.dispose();
    kernel.dispose();
  }
});

it('starts contact history again after a submitted frame has no visible material', async () => {
  const feature = createWaterFluidFeature({
    contactFoam: { resolution: 16, decayPerSecond: 1, strengthPerMps: 1 },
  });
  const material: WaterFluidFoamMaterial = {
    worldIdentity: 'world',
    bodyGuid: 'ocean',
    bodyGeneration: 1,
    materialHandle: 1,
    mapping: { kind: 'mapped', centerXZ: [0, 0], extentM: 16 },
  };
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const plan = (sourceFrame: number, visible: boolean) => {
    const data: WaterFluidFeatureFrame = {
      kind: 'forgeax-water-fluid-frame',
      sourceFrame,
      simulations: [],
      sourceBlockers: [],
      inspection: [],
      contactFoamBodies: [material],
      contactFoam: {
        worldTimes: [{ worldIdentity: 'world', timeSeconds: sourceFrame / 60 }],
        materials: [material],
        roots: [],
        events: [],
      },
    };
    const result = feature.plan(data, {
      frame: { frameNumber: sourceFrame },
      generation: 0,
      caps: device.caps,
      views: [
        {
          identity: 'main',
          render: true,
          frame: { frameNumber: sourceFrame, waterFoamMaterials: visible ? [material] : [] },
          targets: [],
          sceneData: createSceneDataCatalog({
            featureIdentity: feature.identity,
            viewIdentity: 'main',
            generation: 0,
            planIdentity: 'contact-foam',
            rgba16floatRenderable: true,
          }),
        },
      ],
    });
    expect(result.ok).toBe(true);
    const render = waterFluidRenderFrame([feature]);
    assert(render);
    return { data, render };
  };
  const first = plan(1, true);
  expect(first.render.contactFoam?.initialize).toBe(true);
  first.render.required.add('contact-foam/stamp');
  first.render.encoded.add('contact-foam/stamp');
  feature.onFrameSubmitted?.(first.data);
  const continued = plan(2, true);
  expect(continued.render.contactFoam?.initialize).toBe(false);
  feature.onFrameAborted?.(continued.data);
  const hidden = plan(3, false);
  expect(hidden.render.contactFoam).toBeUndefined();
  feature.onFrameSubmitted?.(hidden.data);
  const returned = plan(4, true);
  expect(returned.render.contactFoam?.initialize).toBe(true);
  feature.onFrameAborted?.(returned.data);
});

function recipe(): WaterFluidRecipe {
  const target = (channels: WaterFluidRecipe['targets']['height']['channels']) => ({
    format: 'rgba16float' as const,
    filter: 'linear' as const,
    address: 'repeat' as const,
    origin: 'top-left' as const,
    channels,
    clear: [0, 0, 0, 1] as const,
  });
  return {
    kind: 'water-simulation-recipe',
    system: 'fluid-simulation',
    configurationVersion: 1,
    solverMode: 'ripple',
    terrainMode: 'constant-depth',
    resolution: [16, 16],
    virtualFps: 60,
    maxStepsPerFrame: 5,
    gridExtentM: [24, 24],
    waveFoam: { resolution: 16, gridExtentM: 24 },
    maxImpulses: 8,
    impulseNoiseGuid: '00000000-0000-7000-8000-000000000001',
    targets: {
      height: target('ripple-height-m'),
      velocity: target('velocity-xz-m/s'),
      normalHeight: target('normal-xz-height-m'),
      forces: target('height-foam-mask'),
      velocityForces: target('velocity-xz-m/s'),
      wave: target('wave-foam'),
      foam: target('foam'),
    },
    injectionLimits: {
      heightDeltaM: { encodedRange: [-2, 2], unit: 'm' },
      foamStrength: { encodedRange: [0, 4], unit: 'unitless' },
    },
    parameters: {
      travelSpeed: 0.95,
      rippleDamping: 0.01,
      rippleFoamDamping: 0.998,
      rippleFoamErasure: 0.1,
      fluidDampingPerSecond: 0.1,
      gravityMPerSecSquared: 9.8,
      shallowEdgeLengthM: 0.001,
      shallowFadingBackPerSecond: 0.25,
      terrainUseWaterDepthOnly: 0,
      shallowFoamFadePerSecond: 2,
      shallowFoamInjection: 0.5,
      shallowVelocityForFoamMPerSecond: 1.28,
      shallowFoamSlopeMinimum: 0.5,
      shallowFoamSlopeRange: 0.05,
      shallowNormalHeightScale: 5,
      constantWaterDepthM: 2,
      evaporationMPerSecond: 0,
      maskThreshold: 0.5,
      normalHeightScale: 1,
      waveNormalAmount: 10,
      waveNormalBias: 0,
      waveMinimumHeightM: 0.48,
      normalDefaultDepthM: 0,
      normalFoamAmount: 0.01,
      normalFoamHeightScale: 16,
      normalEdgeFalloff: 0.2,
      waveHeightDivisorM: 0.48,
      waveEdgeFalloff: 0.2,
      waveTimeBiasSeconds: 0,
      foamFadePerFrame: 0.006,
      foamDiffusion: 0.5,
      foamEdgeFalloff: 0.2,
      foamWetPerMeter: 2,
      foamWetFadePerFrame: 0.001,
      foamToneMapDensity: 0.1,
    },
    shallowFoamEnabled: true,
    foamEnabled: true,
    materialGuids: [],
    textureGuids: [],
  };
}

async function fixture(
  configuration = recipe(),
  instanceId = 'fluid',
  ocean = false,
  info = false,
) {
  const packageId = definePackageId('019a0000-0000-7000-8000-000000000491');
  const guid = (key: string) => AssetGuid.format(AssetGuid.derive(packageId, key));
  const zone = {
    kind: 'water-zone' as const,
    extentM: { spanXM: 16, spanZM: 16 },
    tileSizeM: 4,
    tessellationFactor: 1,
    lodScale: 1,
    waterInfo: {
      resolution: { widthPx: 16, heightPx: 16 },
      format: 'rgba16f' as const,
      blurRadius: 0,
      localTessellation: false,
    },
  };
  const point = (inputKey: number, x: number, z: number) => ({
    inputKey,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 1,
    depthM: 2,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  const packed = (
    await buildWaterPackOutputs(
      {
        body: {
          kind: 'water-body',
          type: 'lake',
          ...(info ? { zoneGuid: guid('zone') } : {}),
          ...(ocean
            ? {
                type: 'ocean' as const,
                oceanExtentM: [100, 100] as const,
                centerOnWaterZone: false,
              }
            : {}),
          spline: {
            closed: true,
            points: [point(0, -2, -2), point(1, 2, -2), point(2, 2, 2), point(3, -2, 2)],
          },
          baseHeightM: 0,
          overlapPriority: 0,
          maxWaveHeightM: 0.2,
          surfaceMaterialGuid: guid('material'),
          flags: { affectsWaterInfo: info, affectsWaterMesh: false, affectsLandscape: false },
          collision: { type: 'none', enabled: false },
          queryFootprint: [
            [-2, -2],
            [2, -2],
            [2, 2],
            [-2, 2],
          ],
        },
      },
      { packageId },
    )
  ).unwrap();
  let dependency: WaterDependencySnapshot = {
    guid: guid('waves'),
    kind: 'water-wave-set',
    field: 'waveSetGuid',
    status: info ? 'valid' : 'pending',
    ...(info
      ? {
          payload: cookWaterAsset({
            kind: 'water-wave-set',
            waveSource: {
              kind: 'predefined',
              waves: [{ directionXZ: [1, 0], wavelengthM: 8, amplitudeM: 0.2, steepness: 0.1 }],
            },
            depthMaskM: 2,
            maxWaveHeightM: 0.2,
            timeSource: 'scene-clock',
          }).unwrap(),
        }
      : {}),
  };
  let visibleReady = false;
  const outputs = new Map(Object.entries(packed).map(([key, value]) => [guid(key), value]));
  const systemDependencies = (
    asset: import('@forgeax/engine-types').WaterBodyAsset,
  ): WaterDependencySnapshot[] => [
    dependency,
    ...(info
      ? ['waterInfoMeshGuid', 'dilatedWaterInfoMeshGuid', 'visibleMeshGuid'].flatMap((field) => {
          const key = asset[field as keyof typeof asset];
          if (typeof key !== 'string') return [];
          return [
            {
              guid: key,
              field,
              kind: 'mesh',
              status: 'valid' as const,
              payload: outputs.get(key),
            },
          ];
        })
      : []),
  ];
  const system = new WaterSystem(
    (key) => (info && key === guid('zone') ? { generation: 1, asset: zone } : undefined),
    systemDependencies,
    () => (info ? [{ guid: guid('zone'), generation: 1, asset: zone }] : []),
  );
  const body = system
    .mountBody('body', '1', { ...packed.body, waveSetGuid: guid('waves') })
    .unwrap();
  if (info) {
    const snapshot = system.snapshot.bind(system);
    const snapshots = system.snapshots.bind(system);
    const withLoading = (body: NonNullable<ReturnType<typeof snapshot>>) =>
      visibleReady
        ? body
        : {
            ...body,
            dependencies: body.dependencies.map((entry) =>
              entry.field === 'visibleMeshGuid'
                ? {
                    guid: entry.guid,
                    kind: entry.kind,
                    field: 'visibleMeshGuid',
                    status: 'pending' as const,
                  }
                : entry,
            ),
          };
    vi.spyOn(system, 'snapshot').mockImplementation((guid) => {
      const body = snapshot(guid);
      return body === undefined ? undefined : withLoading(body);
    });
    vi.spyOn(system, 'snapshots').mockImplementation(() => snapshots().map(withLoading));
  } else
    vi.spyOn(system, 'snapshot').mockImplementation(() => ({
      ...body,
      dependencies: [dependency],
    }));
  system.fluid
    .reconcile([
      {
        instanceId,
        recipeGuid: 'recipe',
        recipeVersion: '1',
        recipe: configuration,
        bodyGuid: body.guid,
        bodyGeneration: body.sceneGeneration,
        centerM: [0, 0, 0],
        waveFoamCenterM: [0, 0, 0],
        enabled: true,
        resetRevision: 0,
        impulseNoiseDependency: {
          guid: configuration.impulseNoiseGuid,
          kind: 'texture',
          status: 'valid',
        },
      },
    ])
    .unwrap();
  system.fluid
    .enqueueImpulse(instanceId, {
      kind: 'direct',
      positionM: [0, 0, 0],
      radiusM: 1,
      heightDeltaM: 0.2,
      lifetimeSeconds: 0,
      foamStrength: 0.5,
    })
    .unwrap();
  const assets = new AssetRegistry();
  publishRuntimeAssets(assets, [
    {
      guid: configuration.impulseNoiseGuid,
      asset: {
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        format: 'rgba8unorm-srgb',
        colorSpace: 'srgb',
        data: new Uint8Array([127, 127, 127, 255]),
        mips: { kind: 'none' },
      },
    },
  ]);
  (await assets.load(configuration.impulseNoiseGuid, 'texture')).unwrap();
  const world = new World({ assets });
  world.insertResource(WATER_SYSTEM_RESOURCE, system);
  world.update(1 / 60).unwrap();
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const feature = createWaterFluidFeature();
  const host = createLocalFluidHost(feature);
  const run = () =>
    host.run([
      {
        identity: 'main',
        render: true,
        world: world,
        frameNumber: 1,
        generation: 0,
        caps: device.caps as never,
      },
    ]);
  const change = (status: WaterDependencySnapshot['status']) => {
    dependency =
      status === 'failed'
        ? {
            ...dependency,
            status,
            failure: { code: 'load-failed', expected: 'wave bytes', hint: 'repair catalog' },
          }
        : {
            guid: guid('waves'),
            kind: 'water-wave-set',
            field: 'waveSetGuid',
            status,
            ...(status === 'valid'
              ? {
                  payload: cookWaterAsset({
                    kind: 'water-wave-set',
                    waveSource: {
                      kind: 'predefined',
                      waves: [
                        { directionXZ: [1, 0], wavelengthM: 8, amplitudeM: 0.2, steepness: 0.1 },
                      ],
                    },
                    depthMaskM: 2,
                    maxWaveHeightM: 0.2,
                    timeSource: 'scene-clock',
                  }).unwrap(),
                }
              : {}),
          };
  };
  const dispose = () => {
    host.dispose();
    system.fluid.clear();
    assets.dispose();
  };
  const visibleGuid = (packed.body as import('@forgeax/engine-types').WaterBodyAsset)
    .visibleMeshGuid;
  const readyInfo = () => {
    visibleReady = true;
    const body = system.snapshot('body');
    assert(body);
    system
      .acceptOutput('body', 'geometry', body.outputGenerations.geometry, {
        generation: 1,
        digest: 'loaded-geometry',
      })
      .unwrap();
  };
  return { system, host, run, change, dispose, world, device, assets, visibleGuid, readyInfo };
}

it('bounds continuous visual contact state during cold GPU preparation and keeps newer contacts after an older acknowledgement', async () => {
  const f = await fixture(recipe(), 'cold-contact', true);
  f.system.fluid.clear();
  const feature = createWaterFluidFeature({
    contactFoam: { resolution: 16, decayPerSecond: 1, strengthPerMps: 1 },
  });
  const reportError = vi.fn();
  const body = f.system.snapshot('body');
  assert(body);
  const root = { rootEntity: 2, rootGeneration: 3, sourceIdentity: 'hull-waterline' };
  const extract = (step: number) => {
    f.world.update(1 / 60).unwrap();
    f.world.insertResource(WATER_VISUAL_CONTACTS_RESOURCE, {
      roots: [root],
      failures: [],
      contacts: Array.from({ length: 128 }, (_, i) => ({
        ...root,
        kind: 'visual-probe' as const,
        sourcePhysicsStep: step,
        queryTimeSeconds: f.world.getResource(Time).elapsed,
        probeId: `probe-${i}`,
        bodyGuid: 'body',
        bodyGeneration: body.sceneGeneration,
        phase: 'contact' as const,
        coverage: 0.4,
        contact: {
          kind: 'water-plane-intersection' as const,
          positionM: [step / 60, 0, i / 128] as const,
          radiusM: 0.2,
          relativeVelocityMps: [1, 0, 0] as const,
        },
      })),
    });
    return feature.extract({ world: f.world, frameNumber: step, views: [], reportError }).unwrap();
  };
  try {
    const first = extract(1);
    const held = first.contactFoam?.events;
    let current = first;
    for (let step = 2; step <= 100; step++) current = extract(step);
    expect(reportError).not.toHaveBeenCalled();
    expect(current.contactFoam?.events).toHaveLength(128);
    expect(current.contactFoam?.events.every((row) => row.event.sourcePhysicsStep === 100)).toBe(
      true,
    );
    expect(held?.every((row) => row.event.sourcePhysicsStep === 1)).toBe(true);
    // The first candidate's acknowledgement must not remove the newer pending state.
    const material: WaterFluidFoamMaterial = {
      worldIdentity: f.world.identity,
      bodyGuid: 'body',
      bodyGeneration: body.sceneGeneration,
      materialHandle: 1,
      mapping: { kind: 'mapped', centerXZ: [0, 0], extentM: 16 },
    };
    const accepted = prepareWaterFluidFoamFrame(
      {
        timeSeconds: 2,
        materials: [material],
        roots: [{ ...root, worldIdentity: f.world.identity }],
        events: first.contactFoam?.events ?? [],
      },
      { resolution: 16, decayPerSecond: 1, strengthPerMps: 1 },
      0,
      1,
    ).unwrap();
    assert(accepted);
    feature.onSourceFrameSubmitted?.(first, {
      kind: 'water-fluid-submitted',
      sourceFrame: 1,
      submitted: [],
      contactFoam: accepted,
    });
    expect(extract(101).contactFoam?.events).toHaveLength(128);
  } finally {
    f.dispose();
  }
});

it('uses explicit hull contact probes ahead of pontoon foam proxies and retains the fallback without probes', async () => {
  const f = await fixture(recipe(), 'contact-authority', true);
  f.system.fluid.clear();
  const body = f.system.snapshot('body');
  assert(body);
  const root = { rootEntity: 2, rootGeneration: 3 };
  const wake = {
    ...root,
    sourcePhysicsStep: 5,
    queryTimeSeconds: f.world.getResource(Time).elapsed,
    fixedDeltaSeconds: 1 / 60,
    pontoonId: 'aft-force-point',
    bodyGuid: 'body',
    bodyGeneration: body.sceneGeneration,
    phase: 'wake' as const,
    positionM: [0, 0, 0] as const,
    forceN: [0, 30, 0] as const,
    contact: {
      kind: 'water-plane-intersection' as const,
      positionM: [0, 0, 0] as const,
      radiusM: 1,
      relativeVelocityMps: [2, 0, 0] as const,
    },
  };
  const unexpectedPhysics = () => {
    throw new Error('This contact-foam fixture only reads completed body dynamics');
  };
  const dynamics: PhysicsBodyDynamics = {
    entity: root.rootEntity,
    generation: root.rootGeneration,
    completedStep: 5,
    nextFixedStep: 6,
    massKg: 1,
    positionM: [0, 0, 0],
    rotation: [0, 0, 0, 1],
    centerOfMassM: [0, 0, 0],
    localCenterOfMassM: [0, 0, 0],
    linearVelocityMps: [2, 0, 0],
    angularVelocityRadps: [0, 0, 0],
    principalInertiaKgM2: [1, 1, 1],
    principalInertiaLocalRotation: [0, 0, 0, 1],
  };
  f.world.insertResource(PhysicsWorldResource, {
    dispose() {},
    setGravity: unexpectedPhysics,
    getGravity: unexpectedPhysics,
    raycast: unexpectedPhysics,
    teleport: unexpectedPhysics,
    synchronizeCharacter: unexpectedPhysics,
    moveAndSlide: unexpectedPhysics,
    step: unexpectedPhysics,
    getBodyCount: unexpectedPhysics,
    hasBody: unexpectedPhysics,
    getCommittedBodyDynamics: () => ok(dynamics),
  });
  f.world.insertResource(WATER_BUOYANCY_RESOURCE, {
    asyncEnabled: false,
    async: {
      execution: 'disabled',
      submitted: 0,
      completed: 0,
      cancelled: 0,
      rejected: 0,
      pending: 0,
      selections: [],
    },
    forceEvents: [],
    steps: [
      {
        entity: root.rootEntity,
        result: ok<WaterBuoyancyStep>({
          ...root,
          physicsStep: 5,
          dynamics,
          overlaps: { ...root, completedStep: 5, current: [], entered: [], exited: [], stale: [] },
          coefficientSolve: {
            sourceSuccess: true,
            sourceStatus: 'computed',
            centerOfMassM: [0, 0, 0],
            centerPontoonsOnCOM: false,
            branch: 'inactive',
            points: [],
            coefficients: [],
            diagnostics: [],
          },
          coefficientCache: { enabledMask: 0, hit: false },
          pontoons: [],
          forceEvents: [],
          splashWakeEvents: [wake],
          riverAccelerationMps2: [0, 0, 0],
          dragAccelerationMps2: [0, 0, 0],
          angularAccelerationRadps2: [0, 0, 0],
          angularDragTorqueNm: [0, 0, 0],
          bodyForceResult: ok(undefined),
          bodyTorqueResult: ok(undefined),
        }),
      },
    ],
    splashWakeEvents: [wake],
  });
  const probe = { ...root, sourceIdentity: 'native-hull-contact' };
  const extract = (explicit: boolean) => {
    f.world.insertResource(WATER_VISUAL_CONTACTS_RESOURCE, {
      roots: explicit ? [probe] : [],
      failures: [],
      contacts: [],
    });
    const feature = createWaterFluidFeature({
      contactFoam: { resolution: 16, decayPerSecond: 1, strengthPerMps: 1 },
    });
    return feature.extract({ world: f.world, frameNumber: 1, views: [] }).unwrap().contactFoam
      ?.events;
  };
  try {
    expect(extract(true)).toEqual([]);
    expect(extract(false)?.map((row) => row.event)).toEqual([wake]);
  } finally {
    f.dispose();
  }
});

it.each([
  false,
  true,
])('skips clocks in worlds without water with contact foam %s', (contactFoam) => {
  const world = new World();
  const read = vi.spyOn(world, 'getResource').mockImplementation(() => {
    throw new Error('A world without water has no fluid clock dependency');
  });
  const feature = createWaterFluidFeature(
    contactFoam
      ? {
          contactFoam: { resolution: 16, decayPerSecond: 1, strengthPerMps: 1 },
        }
      : {},
  );
  for (const source of [new World(), world]) {
    const result = feature.extract({ world: source, frameNumber: 1, views: [] });
    expect(result.unwrap().simulations).toEqual([]);
  }
  expect(read).not.toHaveBeenCalled();
});

it('uses the admitted source World clock independently of another World', async () => {
  const a = await fixture({ ...recipe(), foamEnabled: false }, 'a', true);
  const b = await fixture({ ...recipe(), foamEnabled: false }, 'b', true);
  a.system.fluid.clear();
  b.system.fluid.clear();
  const feature = createWaterFluidFeature({
    contactFoam: { resolution: 16, decayPerSecond: 1, strengthPerMps: 1 },
  });
  a.world.update(0.02).unwrap();
  b.world.update(0.07).unwrap();
  expect(a.world.getResource(Time).elapsed).not.toBe(b.world.getResource(Time).elapsed);
  const body = b.system.snapshot('body');
  assert(body);
  const material: WaterFluidFoamMaterial = {
    worldIdentity: b.world.identity,
    bodyGuid: 'body',
    bodyGeneration: body.sceneGeneration,
    materialHandle: 1,
    mapping: { kind: 'mapped', centerXZ: [0, 0], extentM: 16 },
  };
  try {
    for (const source of [b.world, b.world]) {
      const data = feature.extract({ world: source, frameNumber: 1, views: [] }).unwrap();
      const planned = feature.plan(data, {
        frame: { frameNumber: 1 },
        generation: 0,
        caps: a.device.caps,
        views: [
          {
            identity: 'main',
            render: true,
            frame: { frameNumber: 1, waterFoamMaterials: [material] },
            targets: [],
            sceneData: createSceneDataCatalog({
              featureIdentity: feature.identity,
              viewIdentity: 'main',
              generation: 0,
              planIdentity: 'world-clock',
              rgba16floatRenderable: true,
            }),
          },
        ],
      });
      planned.unwrap();
      expect(waterFluidRenderFrame([feature])?.contactFoam?.timeSeconds).toBe(
        b.world.getResource(Time).elapsed,
      );
      feature.onFrameAborted?.(data);
    }
  } finally {
    a.dispose();
    b.dispose();
  }
});

it('keeps newer Water source history when publication acknowledges equal-time flights in reverse', async () => {
  const f = await fixture({ ...recipe(), foamEnabled: false });
  const feature = createWaterFluidFeature();
  const extract = feature.extract;
  let captured: WaterFluidFeatureFrame | undefined;
  feature.extract = (context) => {
    const result = extract(context);
    if (result.ok) captured = result.value;
    return result;
  };
  const publisher = createRenderPublisher(
    f.world,
    f.assets,
    { source: 'fluid-ack-order', epoch: 1 },
    undefined,
    [feature],
  );
  const seal = () => {
    const candidate = publisher.prepare(0).unwrap();
    const data = captured;
    if (data === undefined) throw new Error('Missing extracted Water source frame');
    const feedback = {
      kind: 'water-fluid-submitted',
      sourceFrame: data.sourceFrame,
      submitted: data.simulations,
    };
    const revision = candidate.packet.revision;
    candidate.accept();
    return { revision, feedback };
  };
  try {
    const older = seal();
    f.system.fluid
      .enqueueImpulse('fluid', {
        kind: 'direct',
        positionM: [0, 0, 0],
        radiusM: 1,
        heightDeltaM: -0.4,
        lifetimeSeconds: 10,
        foamStrength: 0.5,
      })
      .unwrap();
    const newer = seal();
    publisher
      .acknowledgeFeatures(newer.revision, [
        { identity: feature.identity, feedback: newer.feedback },
      ])
      .unwrap();
    publisher
      .acknowledgeFeatures(older.revision, [
        { identity: feature.identity, feedback: older.feedback },
      ])
      .unwrap();
    expect(f.system.fluid.inspect().fluid).toMatchObject({
      queuedImpulses: 0,
      activeImpulses: [{ sequence: 2, heightDeltaM: -0.4 }],
    });
  } finally {
    publisher.dispose();
    f.dispose();
  }
});

it.each([
  'reorder',
  'remove',
] as const)('keeps same-local-ID fluid histories with their World after %s', async (transition) => {
  const instanceId = 'scene-entity:0';
  const configuration = { ...recipe(), foamEnabled: false };
  const a = await fixture(configuration, instanceId);
  const b = await fixture(configuration, instanceId);
  const hosts = new Map([
    [a.world, a.host],
    [b.world, b.host],
  ]);
  const device = a.device;
  const kernel = createUnitTestKernel();
  const fluidKernel = createWaterFluidKernelFeature(kernel.assets);
  const noiseTexId = kernel.assets
    .createTexture({
      format: 18, // rgba8unorm-srgb
      width: 1,
      height: 1,
      usage: 0x04,
    })
    .unwrap();
  let frameNumber = 0;
  const run = (order: readonly World[]) => {
    const histories = new Map<World, TextureId>();
    const frames = new Map<
      World,
      NonNullable<ReturnType<typeof waterFluidRenderFrame>>['simulations'][number]['frame']
    >();
    ++frameNumber;
    for (const world of order) {
      const host = hosts.get(world);
      if (host === undefined) throw new Error('Missing source World host');
      const batch = host.run([
        {
          identity: 'main',
          render: true,
          world,
          frameNumber,
          generation: 0,
          caps: device.caps as never,
        },
      ]);
      expect(batch.frame.errors).toEqual([]);
      const render = waterFluidRenderFrame(host.features);
      if (render === undefined) throw new Error('Missing source World fluid frame');
      const builder = new KernelRenderGraphBuilder<undefined>();
      fluidKernel
        .installIntoGraph(builder, {
          waterFluid: render,
          waterInfoPublication: undefined,
          resolveImpulseNoise(entry) {
            if (entry.impulseNoise === undefined) throw new Error('Missing fluid noise snapshot');
            return { textureId: noiseTexId, asset: entry.impulseNoise.asset };
          },
        })
        .unwrap();
      const graph = builder.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();
      const simulation = render.simulations[0];
      if (simulation === undefined) throw new Error('Missing source World fluid frame');
      const simId = waterFluidSimulationKey(simulation);
      const heightKey = [...fluidKernel.inspectResources().persistentTextures.entries()].find(
        ([key]) => key.includes(`water-fluid-${simId}-`) && key.endsWith('-height0'),
      );
      if (heightKey === undefined) throw new Error('Missing World fluid history texture');
      histories.set(world, heightKey[1]);
      frames.set(world, simulation.frame);
      graph.execute(kernel, undefined).unwrap();
      host.submit();
    }
    return { frames, histories };
  };
  const impulse = {
    kind: 'direct' as const,
    positionM: [0, 0, 0] as const,
    radiusM: 1,
    heightDeltaM: 0.2,
    lifetimeSeconds: 0,
    foamStrength: 0.5,
  };
  try {
    run([a.world, b.world]);
    expect(a.system.fluid.enqueueImpulse(instanceId, impulse).unwrap()).toBe(2);
    a.world.update(4.5 / 60).unwrap();
    b.world.update(1.5 / 60).unwrap();
    const before = run([a.world, b.world]);
    const previousA = before.frames.get(a.world);
    const previousB = before.frames.get(b.world);
    if (previousA === undefined || previousB === undefined)
      throw new Error('Missing submitted frames');
    const lastStep = (frame: typeof previousA) => frame.steps.at(-1)?.fixedStep ?? frame.baseStep;
    expect(previousA.simulationGeneration).toBe(previousB.simulationGeneration);
    expect(lastStep(previousA)).toBeGreaterThan(lastStep(previousB));
    expect(b.system.fluid.enqueueImpulse(instanceId, impulse).unwrap()).toBe(2);
    a.world.update(1.5 / 60).unwrap();
    b.world.update(1.5 / 60).unwrap();
    const after = run(transition === 'reorder' ? [b.world, a.world] : [b.world]);
    const currentB = after.frames.get(b.world);
    if (currentB === undefined) throw new Error('Missing remaining World fluid frame');
    expect.soft(currentB.baseStep).toBe(lastStep(previousB));
    expect.soft(currentB.pendingImpulses.map((force) => force.sequence)).toEqual([2]);
    expect.soft(after.histories.get(b.world)).toBe(before.histories.get(b.world));
    expect.soft(after.histories.get(b.world)).not.toBe(before.histories.get(a.world));
    if (transition === 'reorder') {
      const currentA = after.frames.get(a.world);
      if (currentA === undefined) throw new Error('Missing reordered World fluid frame');
      expect.soft(currentA.baseStep).toBe(lastStep(previousA));
      expect.soft(after.histories.get(a.world)).toBe(before.histories.get(a.world));
    }
  } finally {
    for (const host of hosts.values()) host.abort();
    fluidKernel.dispose();
    kernel.dispose();
    a.dispose();
    b.dispose();
  }
});

it.each([
  0.001, 0.02,
])('projects forces before grid movement and publishes the actual solver center at time %s', async (time) => {
  const configuration = { ...recipe(), foamEnabled: false };
  const input = {
    instanceId: 'moving-fluid',
    recipeGuid: 'recipe',
    recipeVersion: '1',
    recipe: configuration,
    bodyGuid: 'body',
    bodyGeneration: 1,
    centerM: [0, 0, 0] as const,
    waveFoamCenterM: [0, 0, 0] as const,
    enabled: true,
    resetRevision: 0,
    impulseNoiseDependency: {
      guid: configuration.impulseNoiseGuid,
      kind: 'texture',
      status: 'valid' as const,
    },
  };
  const worldIdentity = new World().identity;
  const initial = prepareWaterFluidFrame(input, 1, 0, 0, 0, []);
  const requested = { ...input, centerM: [1.375, 0, -0.25] as const };
  const frame = prepareWaterFluidFrame(requested, 1, time, 0, 1, [], initial);
  const render = {
    token: 'moving-grid',
    frameNumber: 1,
    deviceGeneration: 0,
    simulations: [{ worldIndex: 0, worldIdentity, frame }],
    encoded: new Set<string>(),
    required: new Set<string>(),
    waterInfoViewIdentity: undefined,
  };
  const kernel = createUnitTestKernel();
  const uploads = kernel.uploads;
  const fluidKernel = createWaterFluidKernelFeature(kernel.assets);
  try {
    const initialBuilder = new KernelRenderGraphBuilder<undefined>();
    fluidKernel
      .installIntoGraph(initialBuilder, {
        waterFluid: { ...render, simulations: [{ worldIndex: 0, worldIdentity, frame: initial }] },
        waterInfoPublication: undefined,
      })
      .unwrap();
    const previous = initialBuilder.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();
    previous.execute(kernel, undefined).unwrap();
    const normalHeightBefore = [
      ...fluidKernel.inspectResources().persistentTextures.entries(),
    ].find(([key]) => key.endsWith('-normal-height'))?.[1];
    if (normalHeightBefore === undefined)
      throw new Error('Missing accepted normal-height resource');

    const heldEntry = { worldIndex: 0, worldIdentity, frame: initial };
    const heldFrame = {
      ...render,
      simulations: [heldEntry],
      required: new Set<string>(),
      encoded: new Set<string>(),
    };
    const holdBuilder = new KernelRenderGraphBuilder<undefined>();
    fluidKernel
      .installIntoGraph(holdBuilder, {
        waterFluid: heldFrame,
        waterInfoPublication: undefined,
        heldSimulations: new Set([waterFluidSimulationKey(heldEntry)]),
      })
      .unwrap();
    const held = holdBuilder.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();
    const normalHeightHeld = [...fluidKernel.inspectResources().persistentTextures.entries()].find(
      ([key]) => key.endsWith('-normal-height'),
    )?.[1];
    expect(normalHeightHeld).toBe(normalHeightBefore);
    held.execute(kernel, undefined).unwrap();
    expect(heldFrame.required.size).toBe(0);
    expect(heldFrame.encoded.size).toBe(0);
    expect(held.inspect().passes.some((pass) => pass.name.includes('-tick-'))).toBe(false);

    uploads.clear();
    const builder = new KernelRenderGraphBuilder<undefined>();
    fluidKernel
      .installIntoGraph(builder, {
        waterFluid: render,
        waterInfoPublication: undefined,
      })
      .unwrap();
    const graph = builder.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();
    graph.execute(kernel, undefined).unwrap();
    const uploaded = (suffix: string) => {
      const values = [...uploads].find(([label]) => label.endsWith(suffix))?.[1];
      if (values === undefined) throw new Error(`Missing ${suffix} upload`);
      return Array.from(values.slice(4, 6));
    };
    expect(uploaded('-force-params')).toEqual([0, 0]);
    expect(uploaded('-tick-params')).toEqual(
      time < 1 / configuration.virtualFps ? [0, 0] : [1.375, -0.25],
    );
    expect(frame.initialize).toBe(false);
    expect(graph.inspect().passes.some((pass) => pass.name.includes('-initialize-'))).toBe(false);
  } finally {
    fluidKernel.dispose();
    kernel.dispose();
  }
});

it('holds a cold wave dependency and queued force until a ready frame can plan', async () => {
  const f = await fixture();
  try {
    const pending = f.run();
    expect(pending.frame.preparationPendingReason).toMatchObject({
      featureIdentity: 'water-fluid-simulation',
      preparationStage: 'source-plan',
      reason: 'asset-dependency-pending',
    });
    expect(pending.frame.errors).toEqual([]);
    expect(waterFluidRenderFrame(f.host.features)).toBeUndefined();
    f.host.submit();
    expect(f.system.fluid.inspect().fluid).toMatchObject({
      kind: 'initializing',
      queuedImpulses: 1,
    });
    f.change('valid');
    f.world.update(1 / 60).unwrap();
    const ready = f.run();
    expect(
      ready.frame.preparationPending,
      JSON.stringify(ready.frame.preparationPendingReason),
    ).not.toBe(true);
    const render = waterFluidRenderFrame(f.host.features);
    expect(render?.simulations[0]?.frame.impulses).toHaveLength(1);
    expect(render?.simulations[0]?.frame.initialize).toBe(true);
    expect(render?.simulations[0]?.frame.timeSeconds).toBe(f.world.getResource(Time).elapsed);
  } finally {
    f.dispose();
  }
});

it.each([
  'unavailable',
  'failed',
  'invalid-kind',
] as const)('keeps %s wave dependencies as structured faults after pending', async (status) => {
  const f = await fixture();
  try {
    expect(f.run().frame.errors).toEqual([]);
    f.host.abort();
    f.change(status);
    const failed = f.run();
    expect(failed.frame.errors).toEqual([
      expect.objectContaining({
        code: 'render-feature-stage-failed',
        detail: expect.objectContaining({ cause: expect.objectContaining({ status }) }),
      }),
    ]);
    expect(waterFluidRenderFrame(f.host.features)).toBeUndefined();
    f.host.submit();
    expect(f.system.fluid.inspect().fluid).toMatchObject({
      kind: 'initializing',
      queuedImpulses: 1,
    });
  } finally {
    f.dispose();
  }
});

it('selects compute, WebGL2 float raster fallback, or disabled for Water Fluid simulation', () => {
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: true,
      supportsStorageTexture: true,
    }),
  ).toBe('compute');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: false,
      supportsStorageTexture: false,
      rgba32floatRenderable: true,
      rgba16floatRenderable: true,
    }),
  ).toBe('raster');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: false,
      supportsStorageTexture: false,
      rgba32floatRenderable: false,
      rgba16floatRenderable: true,
    }),
  ).toBe('raster');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: true,
      supportsStorageTexture: false,
      rgba32floatRenderable: false,
      rgba16floatRenderable: true,
    }),
  ).toBe('raster');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: false,
      supportsStorageTexture: false,
      rgba32floatRenderable: false,
      rgba16floatRenderable: false,
    }),
  ).toBe('disabled');
});

it.each([
  {
    rgba32floatRenderable: true,
    expectedFormat: 'rgba32float' as const,
    expectedCode: TEXTURE_FORMAT_RGBA32_FLOAT,
  },
  {
    rgba32floatRenderable: false,
    expectedFormat: 'rgba16float' as const,
    expectedCode: TEXTURE_FORMAT_RGBA16_FLOAT,
  },
])('runs Water Fluid kernel feature in non-compute raster mode ($expectedFormat) with zero STORAGE_BINDING and ping-pong separation', ({
  rgba32floatRenderable,
  expectedFormat,
  expectedCode,
}) => {
  const registeredShaders: { label?: string; code: string; compute?: string }[] = [];
  const createdTextures: { label?: string; format: number; usage: number }[] = [];
  let nextId = 1;
  const assets: KernelAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: (desc) => {
      createdTextures.push({ label: desc.label, format: desc.format, usage: desc.usage });
      return ok(nextId++ as TextureId);
    },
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
      registeredShaders.push({
        label: desc.label,
        code: desc.code ?? '',
        compute: desc.computeEntryPoint,
      });
      return ok(nextId++ as ShaderProgramId);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };

  const handle = createWaterFluidKernelSimFeature(assets, {
    supportsCompute: false,
    supportsStorageTexture: false,
    rgba32floatRenderable,
    rgba16floatRenderable: true,
  }).unwrap();
  try {
    expect(handle.mode).toBe('raster');
    expect(handle.inspect().mode).toBe('raster');
    expect(handle.inspect().stateFormat).toBe(expectedFormat);

    // Zero compute shaders and zero texture_storage_2d in WebGL2 raster mode.
    expect(registeredShaders.length).toBeGreaterThan(0);
    expect(registeredShaders.some((s) => s.compute !== undefined)).toBe(false);
    expect(registeredShaders.some((s) => s.code.includes('@compute'))).toBe(false);
    expect(registeredShaders.some((s) => s.code.includes('texture_storage_2d'))).toBe(false);

    const fluidRecipe = { ...recipe(), resolution: [16, 16] as const, foamEnabled: false };
    const simFrame = prepareWaterFluidFrame(
      {
        instanceId: 'fluid-raster-test',
        recipeGuid: 'recipe-raster',
        recipeVersion: '1',
        recipe: fluidRecipe,
        bodyGuid: 'body-raster-1',
        bodyGeneration: 1,
        centerM: [0, 0, 0] as const,
        waveFoamCenterM: [0, 0, 0] as const,
        enabled: true,
        resetRevision: 0,
        impulseNoiseDependency: {
          guid: fluidRecipe.impulseNoiseGuid,
          kind: 'texture',
          status: 'valid' as const,
        },
      },
      1,
      1 / 30,
      0,
      0,
      [],
    );
    const setRes = handle.setFrames([simFrame]);
    expect(setRes.accepted).toHaveLength(1);
    expect(setRes.refused).toEqual([]);

    // Every allocated fluid state & field texture has ZERO STORAGE_BINDING (0x08) and has RENDER_ATTACHMENT (0x10).
    expect(createdTextures.length).toBeGreaterThanOrEqual(3);
    for (const tex of createdTextures) {
      expect(tex.usage & 0x08, `${tex.label} must not request STORAGE_BINDING`).toBe(0);
      expect(tex.usage & 0x10, `${tex.label} must request RENDER_ATTACHMENT`).toBe(0x10);
    }
    const stateTextures = createdTextures.filter((t) => t.label?.includes('.state'));
    expect(stateTextures.length).toBeGreaterThanOrEqual(2);
    for (const st of stateTextures) {
      expect(st.format).toBe(expectedCode);
    }

    // Compile into a KernelRenderGraph and verify zero compute passes + ping-pong separation.
    const graph = new KernelRenderGraphBuilder<never>();
    const computeSpy = vi.spyOn(graph, 'addComputePass');
    const rasterSpy = vi.spyOn(graph, 'addRasterPass');
    const dummyTargets = {
      sceneColor: graph
        .createTexture('color', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap(),
      sceneDepth: graph
        .createTexture('depth', { format: 'depth32float', width: 16, height: 16 })
        .unwrap(),
      currentColor: graph
        .createTexture('curr', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap(),
    };
    expect(handle.feature.install(graph, dummyTargets as never).ok).toBe(true);
    expect(computeSpy).not.toHaveBeenCalled();

    const rasterNames = rasterSpy.mock.calls.map(([name]) => name);
    expect(rasterNames.some((n) => n.startsWith(WATER_FLUID_RIPPLE_RASTER_PASS))).toBe(true);
    expect(rasterNames.some((n) => n.startsWith(WATER_FLUID_SHALLOW_RASTER_PASS))).toBe(true);
    expect(rasterNames.some((n) => n.startsWith(WATER_FLUID_PACK_RASTER_PASS))).toBe(true);
    expect(rasterNames.some((n) => n.startsWith(WATER_FLUID_BAKE_RASTER_PASS))).toBe(true);

    // No raster pass reads any texture it writes as a color attachment (zero WebGL2 feedback loop).
    for (const [passName, desc] of rasterSpy.mock.calls) {
      const writeTargets = new Set(desc.colorAttachments.map((att) => att.target));
      for (const readRef of desc.reads ?? []) {
        const readTarget =
          typeof readRef === 'object' && 'texture' in readRef ? readRef.texture : readRef;
        expect(
          writeTargets.has(readTarget as never),
          `${passName} must not read and write the same ping-pong texture`,
        ).toBe(false);
      }
    }
  } finally {
    handle.dispose();
  }
});

it('disables Water Fluid cleanly when neither compute nor float render targets are supported', () => {
  let shaderCount = 0;
  let texCount = 0;
  const assets: KernelAssetApi = {
    createMesh: () => ok(1 as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => {
      texCount += 1;
      return ok(texCount as TextureId);
    },
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(1 as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(1 as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(1 as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => {
      shaderCount += 1;
      return ok(shaderCount as ShaderProgramId);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(1 as never),
    destroyMaterial: () => ok(undefined),
  };

  const handle = createWaterFluidKernelSimFeature(assets, {
    supportsCompute: false,
    supportsStorageTexture: false,
    rgba32floatRenderable: false,
    rgba16floatRenderable: false,
  }).unwrap();
  expect(handle.mode).toBe('disabled');
  expect(shaderCount).toBe(0);
  expect(texCount).toBe(0);

  const fluidRecipe = { ...recipe(), resolution: [16, 16] as const, foamEnabled: false };
  const simFrame = prepareWaterFluidFrame(
    {
      instanceId: 'fluid-disabled-test',
      recipeGuid: 'recipe-disabled',
      recipeVersion: '1',
      recipe: fluidRecipe,
      bodyGuid: 'body-disabled-1',
      bodyGeneration: 1,
      centerM: [0, 0, 0] as const,
      waveFoamCenterM: [0, 0, 0] as const,
      enabled: true,
      resetRevision: 0,
      impulseNoiseDependency: {
        guid: fluidRecipe.impulseNoiseGuid,
        kind: 'texture',
        status: 'valid' as const,
      },
    },
    1,
    1 / 30,
    0,
    0,
    [],
  );
  const setRes = handle.setFrames([simFrame]);
  expect(setRes.accepted).toEqual([]);
  expect(setRes.refused).toEqual([
    { instanceId: 'fluid-disabled-test', reason: 'capability-unsupported' },
  ]);
  handle.dispose();
});
