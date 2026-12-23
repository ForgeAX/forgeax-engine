// Wave 1A P0 Render Worker GPU end-to-end parity gate on Dawn Metal:
// Verifies that Terrain, WaterBodyInstance + WaterZoneInstance (flat buildWaterMaterialFamily),
// and VolumetricCloudLayer (authored evaluateCloudMedium + CloudParameters) all render
// through the split RenderPublisher -> encodeRenderPublication -> createKernelPublishedRendererAdapter
// -> createKernelCompatRenderer pipeline instead of silently dropping to empty frames.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { terrainContribution } from '@forgeax/engine-assets-runtime/terrain';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { AssetGuid as WaterAssetGuid } from '@forgeax/engine-pack/guid';
import { createKernelCompatRenderer, createRenderPublisher } from '@forgeax/engine-runtime';
import { RENDER_WORLD_COMPONENTS } from '@forgeax/engine-runtime/internal/publication';
import {
  GlobalTransform,
  propagateTransforms,
  scenePlugin,
  Transform,
} from '@forgeax/engine-scene';
import {
  type AssetHandle,
  type MaterialAsset,
  ok,
  type TerrainAsset,
  type TextureAsset,
} from '@forgeax/engine-types';
import {
  buildWaterPackOutputs,
  createWaterMaterialAsset,
  deriveWaterMaterialFamilyGuids,
  WaterBodyInstance,
  WaterZoneInstance,
  waterAssetDecoderContributions,
} from '@forgeax/engine-water';
import { appWater } from '@forgeax/engine-water/app';
import {
  buildUnderwaterPostProcessMaterialAsset,
  buildWaterInfoMaterialAsset,
  WaterContent,
} from '@forgeax/engine-water/content';
import { describe, expect, it, vi } from 'vitest';
import { publishRuntimeAssets } from '../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import { definePackageId } from '../../../pack/src/pack-authoring';
import {
  AmbientOcclusion,
  ANTIALIAS_TSR,
  Atmosphere,
  CAMERA_EXPOSURE_MODE_AUTO_UE,
  Camera,
  DepthOfField,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  PlanarReflection,
  ProjectedDecal,
  perspective,
  ReflectionProbe,
  type RenderFeature,
  ScreenSpaceReflection,
  Skylight,
  TRANSPARENCY_WEIGHTED_BLENDED,
  VolumetricFog,
  VolumetricFogSamplingValue,
} from '../../../render/src/index';
import type { Terrain as TerrainComponent } from '../../../terrain/src/index';

vi.mock('@forgeax/engine-render', () => import('../../../render/src/index'));
vi.mock('@forgeax/engine-render/internal', () => import('../../../render/src/internal'));
vi.mock('@forgeax/engine-render/kernel', () => import('../../../render/src/kernel/index'));

// Use the exact Terrain component token from RENDER_WORLD_COMPONENTS rather than mocking
// `@forgeax/engine-terrain`: packages/app does not depend on `@forgeax/engine-terrain`, so
// `vi.mock('@forgeax/engine-terrain', ...)` cannot intercept `packages/render`'s resolution on
// a clean workspace without hoisted root symlinks.
const Terrain = RENDER_WORLD_COMPONENTS.find(
  (component) => component.name === 'Terrain',
) as typeof TerrainComponent;
if (Terrain === undefined) {
  throw new Error('Terrain component missing from RENDER_WORLD_COMPONENTS');
}

import { samplerContribution } from '../../../render/src/assets/asset-decoders';
import {
  cloudMaterialDecoder,
  cloudMaterialInstanceDecoder,
  cloudMaterialInstanceKind,
  cloudMaterialKind,
} from '../../../render/src/cloud/authoring/assets';
import { cloudIdentity } from '../../../render/src/cloud/authoring/identity';
import {
  cloudMediumModule,
  cloudRendererParameterNames,
} from '../../../render/src/cloud/authoring/renderer-program';
import {
  CLOUD_RENDERER_UNIFORM_ABI_VERSION,
  type CloudMaterialAsset,
  type CloudMaterialInstanceAsset,
} from '../../../render/src/cloud/contracts';
import { VolumetricCloudLayer } from '../../../render/src/components/volumetric-cloud-layer';
import { createKernelPublishedRendererAdapter } from '../execution/worker-published-kernel-bridge';

function makeCheckerTexture(
  size: number,
  colorA: readonly [number, number, number],
  colorB: readonly [number, number, number],
  cellPx = 16,
): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const pick = ((Math.floor(x / cellPx) + Math.floor(y / cellPx)) & 1) === 0;
      const c = pick ? colorA : colorB;
      const o = (y * size + x) * 4;
      data[o] = c[0];
      data[o + 1] = c[1];
      data[o + 2] = c[2];
      data[o + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    mips: { kind: 'none' },
    width: size,
    height: size,
    format: 'rgba8unorm',
    colorSpace: 'srgb',
    data,
  } as unknown as TextureAsset;
}

type WorkerRenderer = ReturnType<typeof createKernelPublishedRendererAdapter>['renderer'];

async function readWorkerDisplay(
  renderer: WorkerRenderer,
  frame: Parameters<WorkerRenderer['observe']>[0],
): Promise<Uint8Array> {
  const completed = await frame.completed;
  if (!completed.ok) {
    throw new Error(`worker frame completion failed: ${completed.error.message}`);
  }
  const obsRes = await renderer.observe(frame, { include: ['final-display'] });
  if (!obsRes.ok) {
    throw new Error(`observe failed: ${obsRes.error.message}`);
  }
  const displayObs = obsRes.value.observations?.find((o) => o.domain === 'final-display');
  if (displayObs === undefined || !(displayObs.bytes instanceof Uint8Array)) {
    throw new Error('display observation missing bytes');
  }
  return displayObs.bytes;
}

async function renderWorldThroughWorkerBridgeDetailed(
  sourceWorld: World,
  sourceAssets: AssetRegistry,
  opts: {
    readonly width?: number;
    readonly height?: number;
    readonly frames?: number;
    readonly checkReplica?: (world: World) => void;
    readonly renderPath?: 'forward' | 'deferred';
    readonly features?: readonly RenderFeature<unknown>[];
  } = {},
) {
  const width = opts.width ?? 64;
  const height = opts.height ?? 64;
  const frames = opts.frames ?? 1;
  const features = opts.features ?? [];
  const identity = { source: 'wave1a-worker-e2e', epoch: 1 } as const;
  const workerAssets = new AssetRegistry();
  for (const contribution of waterAssetDecoderContributions)
    workerAssets.installDecoder(contribution.kind, contribution.decoder);
  workerAssets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
  workerAssets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
  workerAssets.installDecoder(cloudMaterialDecoder.kind, cloudMaterialDecoder.decoder);
  workerAssets.installDecoder(
    cloudMaterialInstanceDecoder.kind,
    cloudMaterialInstanceDecoder.decoder,
  );

  const hostRes = await createKernelCompatRenderer(null, {
    water: appWater.kernel,
    assets: workerAssets,
    width,
    height,
    outputFormat: 'rgba8unorm',
    ...(opts.renderPath !== undefined
      ? { standardProfile: { renderPath: opts.renderPath } as never }
      : {}),
    ...(features.length > 0 ? { features } : {}),
  });
  if (!hostRes.ok) throw new Error(`createKernelCompatRenderer failed: ${hostRes.error.message}`);
  const baseHost = hostRes.value;
  const attach = opts.checkReplica && vi.spyOn(baseHost.renderer, 'attach');
  const adapter = createKernelPublishedRendererAdapter({
    baseRenderer: baseHost.renderer,
    assets: workerAssets,
    identity,
    ...(features.length > 0 ? { features } : {}),
    water: appWater,
  });
  const replica = attach?.mock.calls[0]?.[0];
  attach?.mockRestore();
  const publisher = createRenderPublisher(sourceWorld, sourceAssets, identity, undefined, features);

  try {
    let lastBytes: Uint8Array | undefined;
    const submittedFeatures: { readonly identity: string; readonly feedback: unknown }[] = [];
    for (let f = 0; f < frames; f++) {
      sourceWorld.update(1 / 60).unwrap();
      propagateTransforms(sourceWorld);
      const candidateRes = publisher.prepare(0.5 + f / 60, false);
      if (!candidateRes.ok) {
        throw new Error(`publisher.prepare failed: ${candidateRes.error.message}`);
      }
      const candidate = candidateRes.value;
      const message = candidate.message;
      candidate.accept();
      const armed = adapter.renderer.requestObservation?.(['final-display']);
      if (!armed) throw new Error('Worker renderer observation is unavailable');
      if (!armed.ok) throw armed.error;
      const drawnRes = adapter.renderer.draw({
        publication: message,
        onFeatureSourceSubmitted: (id, feedback) => {
          submittedFeatures.push({ identity: id, feedback });
        },
      });
      if (!drawnRes.ok) {
        throw new Error(`adapter.renderer.draw failed: ${drawnRes.error.message}`);
      }
      lastBytes = await readWorkerDisplay(adapter.renderer, drawnRes.value);
    }
    const inspection = adapter.renderer.inspect();
    if (opts.checkReplica) {
      if (!replica) throw new Error('Worker renderer did not attach a replica');
      opts.checkReplica(replica);
    }
    if (lastBytes === undefined) {
      throw new Error('Expected at least one final-display pixel buffer');
    }
    return { bytes: lastBytes, inspection, submittedFeatures };
  } finally {
    publisher.dispose();
    adapter.renderer.dispose();
  }
}

async function renderWorldThroughWorkerBridge(
  sourceWorld: World,
  sourceAssets: AssetRegistry,
  width = 64,
  height = 64,
): Promise<Uint8Array> {
  return (
    await renderWorldThroughWorkerBridgeDetailed(sourceWorld, sourceAssets, { width, height })
  ).bytes;
}

describe('Wave 1A P0 Render Worker subsystem parity (Dawn Metal GPU)', () => {
  it('renders Terrain with multi-layer checkerboard texture through RenderPublisher -> Worker bridge', async () => {
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
    const world = new World({ assets });
    world.components.register(Terrain).unwrap();

    const checkerTex = assets
      .create(makeCheckerTexture(64, [245, 25, 25], [20, 235, 245], 16) as never)
      .unwrap();
    const sandMat = assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: checkerTex as never,
          roughness: 0.85,
          metallic: 0,
        }),
      )
      .unwrap();
    const terrainHandle = assets
      .create({
        kind: 'terrain',
        columns: 2,
        rows: 2,
        spacing: 16,
        subsectionVertices: 2,
        heights: new Float32Array(4).fill(0),
        weights: new Float32Array(4).fill(1),
        layers: [{ material: sandMat, blend: 'weight', period: 4 }],
      } as unknown as TerrainAsset)
      .unwrap();

    world
      .spawn(
        { component: Transform, data: { pos: [-8, 0, -8] } },
        { component: GlobalTransform, data: {} },
        { component: Terrain, data: { asset: terrainHandle } },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0.1, -0.95, 0.1]),
          color: new Float32Array([1, 1, 1]),
          intensity: 2.5,
          castShadow: false,
        },
      })
      .unwrap();
    world
      .spawn({
        component: Skylight,
        data: { color: new Float32Array([0.2, 0.2, 0.2]), intensity: 0.3 },
      })
      .unwrap();
    const eye: [number, number, number] = [0, 8, 0.1];
    const target: [number, number, number] = [0, 0, 0];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, target, [0, 0, -1]),
          },
        },
        { component: GlobalTransform, data: {} },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 100 }),
            clearColor: new Float32Array([0, 0, 0, 1]),
          },
        },
      )
      .unwrap();
    propagateTransforms(world);

    const px = await renderWorldThroughWorkerBridge(world, assets);
    let redCount = 0;
    let cyanCount = 0;
    for (let y = 16; y < 48; y++) {
      for (let x = 16; x < 48; x++) {
        const o = (y * 64 + x) * 4;
        const r = px[o] ?? 0;
        const b = px[o + 2] ?? 0;
        if (r > b + 40) redCount++;
        if (b > r + 40) cyanCount++;
      }
    }
    expect(redCount).toBeGreaterThan(200);
    expect(cyanCount).toBeGreaterThan(200);
  }, 60_000);

  it('renders WaterBodyInstance + WaterZoneInstance with Stage-2 UE 5.8 water assets through Worker bridge', async () => {
    const renderWaterWorker = async (
      absorptionPerM: readonly [number, number, number],
    ): Promise<readonly [number, number, number]> => {
      const assets = new AssetRegistry();
      for (const contribution of waterAssetDecoderContributions)
        assets.installDecoder(contribution.kind, contribution.decoder);
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
      const world = new World({ assets });
      const ctx = await createWorldContext(world, [
        {
          name: 'worker-water-assets',
          provide: 'assets',
          apply: (c) => c.provide('assets', assets),
        },
        scenePlugin(),
        appWater.plugin(),
      ]);
      if (world.components.resolve('Terrain') === undefined) {
        world.components.register(Terrain).unwrap();
      }

      try {
        const pkgId = definePackageId(
          '01900000-0000-7000-8000-00000000bbbb',
          'worker-water-parity',
        );
        const guids = deriveWaterMaterialFamilyGuids(pkgId);
        const oceanGuid = WaterAssetGuid.format(guids.ocean);
        const farMeshGuid = WaterAssetGuid.format(guids.farMesh);
        const zoneGuid = WaterAssetGuid.format(WaterAssetGuid.derive(pkgId, 'water/zone'));
        const bodyGuid = WaterAssetGuid.format(WaterAssetGuid.derive(pkgId, 'water/ocean'));

        const oceanMat = createWaterMaterialAsset({
          kind: 'ocean',
          overrides: {
            absorptionDistanceM: [
              1 / Math.max(absorptionPerM[0], 1e-3),
              1 / Math.max(absorptionPerM[1], 1e-3),
              1 / Math.max(absorptionPerM[2], 1e-3),
            ],
            absorptionScale: 1.0,
            scatteringScalePerM: 0.01,
            enableWaves: 0.0,
            enableOceanFoam: 0.0,
            foamOpacity: 0.0,
            nearNormalStrength: 0.0,
            distantNormalStrength: 0.0,
            distantNormalStrengthB: 0.0,
          },
        });
        const farMat = createWaterMaterialAsset({
          kind: 'far-mesh',
          overrides: {
            absorptionDistanceM: [
              1 / Math.max(absorptionPerM[0], 1e-3),
              1 / Math.max(absorptionPerM[1], 1e-3),
              1 / Math.max(absorptionPerM[2], 1e-3),
            ],
            absorptionScale: 1.0,
            scatteringScalePerM: 0.01,
            foamOpacity: 0.0,
          },
        });

        const mkPt = (inputKey: number, x: number, z: number) => ({
          inputKey,
          positionM: [x, 0, z] as const,
          arriveTangentM: [0, 0, 0] as const,
          leaveTangentM: [0, 0, 0] as const,
          up: [0, 1, 0] as const,
          widthM: 8,
          depthM: 0.8,
          velocityMPerSec: 0,
          audioIntensity: 0,
        });

        const cooked = await buildWaterPackOutputs(
          {
            'water/zone': {
              kind: 'water-zone',
              extentM: { spanXM: 128, spanZM: 128 },
              tileSizeM: 16,
              tessellationFactor: 4,
              lodScale: 1,
              farMaterialGuid: farMeshGuid,
              farExtentM: { spanXM: 512, spanZM: 512 },
              waterInfo: {
                resolution: { widthPx: 128, heightPx: 128 },
                format: 'rgba16f',
                blurRadius: 0,
                localTessellation: false,
              },
            },
            'water/ocean': {
              kind: 'water-body',
              type: 'ocean',
              zoneGuid,
              baseHeightM: 0,
              overlapPriority: 0,
              surfaceMaterialGuid: oceanGuid,
              flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
              collision: { type: 'none', enabled: false },
              queryFootprint: [
                [-4, -4],
                [4, -4],
                [4, 4],
                [-4, 4],
              ],
              spline: {
                closed: true,
                points: [mkPt(0, -4, -4), mkPt(1, 4, -4), mkPt(2, 4, 4), mkPt(3, -4, 4)],
              },
              oceanExtentM: [128, 128],
              fixedWaterDepthM: 0.8,
            },
          },
          { packageId: pkgId },
        );
        if (!cooked.ok)
          throw new Error(`buildWaterPackOutputs failed: ${JSON.stringify(cooked.error)}`);

        const runtimeSlwAsset = (raw: MaterialAsset): MaterialAsset =>
          ({
            kind: 'material',
            passes: raw.passes,
            parameters: raw.parameters,
            values: raw.values,
          }) as unknown as MaterialAsset;

        const waterRefs = (asset: unknown): string[] => {
          const rec = asset as Record<string, unknown>;
          const out: string[] = [];
          for (const key of [
            'zoneGuid',
            'farMaterialGuid',
            'surfaceMaterialGuid',
            'waterInfoMaterialGuid',
            'underwaterPostProcessMaterialGuid',
            'riverToLakeTransitionMaterialGuid',
            'riverToOceanTransitionMaterialGuid',
            'waveSetGuid',
            'visibleMeshGuid',
            'waterInfoMeshGuid',
            'dilatedWaterInfoMeshGuid',
          ]) {
            const v = rec[key];
            if (typeof v === 'string' && v.length > 0) out.push(v);
          }
          if (Array.isArray(rec.riverSegmentMeshGuids)) {
            for (const g of rec.riverSegmentMeshGuids) if (typeof g === 'string') out.push(g);
          }
          const coll = rec.collision as { meshGuid?: unknown } | undefined;
          if (typeof coll?.meshGuid === 'string') out.push(coll.meshGuid);
          return out;
        };

        publishRuntimeAssets(assets, [
          { guid: oceanGuid, asset: runtimeSlwAsset(oceanMat) },
          { guid: farMeshGuid, asset: runtimeSlwAsset(farMat) },
          { guid: WaterContent.materials['water-info'], asset: buildWaterInfoMaterialAsset() },
          {
            guid: WaterContent.materials.underwater,
            asset: buildUnderwaterPostProcessMaterialAsset(),
          },
          ...Object.entries(cooked.value).map(([sourceKey, asset]) => ({
            guid: WaterAssetGuid.format(WaterAssetGuid.derive(pkgId, sourceKey)),
            asset,
            refs: waterRefs(asset),
          })),
        ]);
        (await assets.load(oceanGuid, 'material')).unwrap();
        (await assets.load(farMeshGuid, 'material')).unwrap();
        const zoneHandle = (await assets.load(zoneGuid, 'water-zone')).unwrap();
        const bodyHandle = (await assets.load(bodyGuid, 'water-body')).unwrap();
        const cookedBody = assets.read(bodyHandle).unwrap();
        for (const meshGuid of [
          cookedBody.waterInfoMeshGuid,
          cookedBody.dilatedWaterInfoMeshGuid,
          cookedBody.visibleMeshGuid,
        ]) {
          if (meshGuid !== undefined) (await assets.load(meshGuid, 'mesh')).unwrap();
        }

        const sandMat = assets
          .create(
            Materials.standard({ baseColor: [0.95, 0.95, 0.95, 1], roughness: 0.9, metallic: 0 }),
          )
          .unwrap();
        const terrainHandle = assets
          .create({
            kind: 'terrain',
            columns: 8,
            rows: 8,
            spacing: 8,
            subsectionVertices: 8,
            heights: new Float32Array(64).fill(-0.8),
            weights: new Float32Array(64).fill(1),
            layers: [{ material: sandMat, blend: 'weight', period: 8 }],
          } as unknown as TerrainAsset)
          .unwrap();

        world
          .spawn(
            { component: Transform, data: { pos: [-28, 0, -28] } },
            { component: GlobalTransform, data: {} },
            { component: Terrain, data: { asset: terrainHandle } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: GlobalTransform, data: {} },
            { component: WaterZoneInstance, data: { zone: zoneHandle } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: GlobalTransform, data: {} },
            { component: WaterBodyInstance, data: { body: bodyHandle } },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0.1, -0.95, -0.1]),
              color: new Float32Array([1, 1, 1]),
              intensity: 3.0,
              castShadow: false,
            },
          })
          .unwrap();
        world
          .spawn({
            component: Skylight,
            data: { color: new Float32Array([0.4, 0.5, 0.6]), intensity: 0.4 },
          })
          .unwrap();
        const eye: [number, number, number] = [0, 8, 0.1];
        const target: [number, number, number] = [0, 0, 0];
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array(eye),
                quat: quat.fromLookAt(quat.create(), eye, target, [0, 0, -1]),
              },
            },
            { component: GlobalTransform, data: {} },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 200 }),
                clearColor: new Float32Array([0.05, 0.05, 0.05, 1]),
              },
            },
          )
          .unwrap();
        propagateTransforms(world);

        const { bytes: px, inspection } = await renderWorldThroughWorkerBridgeDetailed(
          world,
          assets,
          { frames: 2 },
        );
        expect(inspection.perFramePassNames).toContain('water-slw-inner-color');
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let y = 20; y < 44; y++) {
          for (let x = 20; x < 44; x++) {
            const o = (y * 64 + x) * 4;
            r += px[o] ?? 0;
            g += px[o + 1] ?? 0;
            b += px[o + 2] ?? 0;
            n++;
          }
        }
        return [r / n, g / n, b / n];
      } finally {
        await ctx.fiber.dispose();
      }
    };

    const cyanRgb = await renderWaterWorker([3.0, 0.05, 0.05]);
    const amberRgb = await renderWaterWorker([0.05, 0.05, 3.0]);
    expect(
      cyanRgb[2] - cyanRgb[0],
      `cyanRgb=${JSON.stringify(cyanRgb)} amberRgb=${JSON.stringify(amberRgb)}`,
    ).toBeGreaterThan(25);
    expect(
      amberRgb[0] - amberRgb[2],
      `cyanRgb=${JSON.stringify(cyanRgb)} amberRgb=${JSON.stringify(amberRgb)}`,
    ).toBeGreaterThan(25);
  }, 60_000);

  it('renders VolumetricCloudLayer with authored evaluateCloudMedium + CloudParameters through Worker bridge', async () => {
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    // Register pass-through decoders so publishRuntimeAssets binds GUIDs cleanly without disk-pack artifact bytes.
    assets.installDecoder(cloudMaterialKind, {
      decode: async ({ envelope }) => ({
        ok: true as const,
        value: envelope.payload as CloudMaterialAsset,
      }),
    });
    assets.installDecoder(cloudMaterialInstanceKind, {
      decode: async ({ envelope }) => ({
        ok: true as const,
        value: envelope.payload as CloudMaterialInstanceAsset,
      }),
    });
    const world = new World({ assets });

    const params = {
      cloudColor: { kind: 'vector', default: [0.2, 0.2, 0.2] as [number, number, number] },
      density: { kind: 'scalar', default: 0.0025, unit: 'm^-1' as const },
    } as const;
    const customCloudSource = /* wgsl */ `
fn evaluateCloudMedium(ctx: CloudMediumContext, params: CloudParameters) -> CloudMediumSample {
  return CloudMediumSample(params.density, params.cloudColor, vec3<f32>(0.0), 1.0);
}
`;
    const matGuid = '01900000-0000-7000-8000-00000000cccc';
    const instGuid = '01900000-0000-7000-8000-00000000cccd';
    const cloudMat: CloudMaterialAsset = {
      kind: 'cloud-material',
      version: 2,
      model: 'program',
      parameters: params,
      variants: [
        {
          staticValues: {},
          programIdentity: 'default',
          artifact: customCloudSource,
          compilerIdentity: 'test',
          programDigest: 'worker-cloud-magenta-digest',
          bindings: [],
          renderer: {
            uniformAbiVersion: CLOUD_RENDERER_UNIFORM_ABI_VERSION,
            artifact: 'renderer-0.wgsl',
            programDigest: 'worker-cloud-magenta-digest',
            bindings: [],
            parameterNames: cloudRendererParameterNames(params),
          },
        },
      ],
      rendererPrograms: {
        default: cloudMediumModule(customCloudSource, params, {}),
      },
      cookIdentity: 'worker-cloud-magenta',
    };
    const cloudInst: CloudMaterialInstanceAsset = {
      kind: 'cloud-material-instance',
      version: 1,
      material: matGuid,
      parameterIdentity: cloudIdentity(params),
      overrides: {
        cloudColor: [1.0, 0.1, 0.9],
        density: 0.003,
      },
    };
    publishRuntimeAssets(assets, [
      { guid: matGuid, asset: cloudMat as never },
      { guid: instGuid, asset: cloudInst as never, refs: [matGuid] },
    ]);
    const cloudMatHandle = (await assets.load(matGuid, cloudMaterialKind)).unwrap();
    const cloudInstHandle = (await assets.load(instGuid, cloudMaterialInstanceKind)).unwrap();

    world
      .spawn({
        component: VolumetricCloudLayer,
        data: {
          material: cloudMatHandle as AssetHandle<'cloud-material'>,
          materialInstance: cloudInstHandle as AssetHandle<'cloud-material-instance'>,
          enabled: true,
          bottomMeters: 1500,
          thicknessMeters: 3000,
        },
      })
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0.2, -0.95, 0.2]),
          color: new Float32Array([1, 1, 1]),
          intensity: 4.0,
          castShadow: false,
        },
      })
      .unwrap();
    const eye: [number, number, number] = [0, 10, 0];
    const target: [number, number, number] = [0, 110, -100];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
          },
        },
        { component: GlobalTransform, data: {} },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.5, far: 1000 }),
            clearColor: new Float32Array([0.05, 0.08, 0.12, 1]),
          },
        },
      )
      .unwrap();
    propagateTransforms(world);

    const px = await renderWorldThroughWorkerBridge(world, assets);
    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    for (let y = 16; y < 48; y++) {
      for (let x = 16; x < 48; x++) {
        const o = (y * 64 + x) * 4;
        r += px[o] ?? 0;
        g += px[o + 1] ?? 0;
        b += px[o + 2] ?? 0;
        n++;
      }
    }
    expect(r / n).toBeGreaterThan((g / n) * 1.45);
    expect(b / n).toBeGreaterThan((g / n) * 1.35);
  }, 60_000);

  it('bridges Atmosphere, VolumetricFog, GTAO, SSR, DepthOfField, directional shafts, AutoExposure, and TSR through Worker bridge on Metal GPU', async () => {
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });

    const boxMesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const boxMat = assets
      .create(
        Materials.standard({ baseColor: [0.85, 0.85, 0.85, 1], roughness: 0.3, metallic: 0.2 }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, -4], scale: [2, 2, 2] } },
        { component: GlobalTransform, data: {} },
        { component: MeshFilter, data: { assetHandle: boxMesh } },
        { component: MeshRenderer, data: { materials: [boxMat] } },
      )
      .unwrap();
    const sunEnt = world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0.15, -0.35, -0.92]),
          // The real sun is behind the camera. Both passes require the published override.
          lightShaftOverrideDirection: [0.15, -0.25, 0.92],
          lightShaftOcclusion: true,
          occlusionMaskDarkness: 0.25,
          occlusionDepthRange: 80,
          lightShaftBloom: true,
          bloomScale: 1.5,
          bloomThreshold: 0.1,
          bloomMaxBrightness: 8,
          bloomTint: [1, 0.6, 0.3],
          color: new Float32Array([1, 0.95, 0.85]),
          intensity: 4.0,
          castShadow: false,
        },
      })
      .unwrap();
    world.spawn({ component: Atmosphere, data: {} }).unwrap();
    world
      .spawn({
        component: VolumetricFog,
        data: {
          light: sunEnt,
          boundsMin: [-20, -5, -20],
          boundsMax: [20, 15, 20],
          extinction: [0.04, 0.04, 0.04],
          albedo: [0.9, 0.85, 0.75],
          emission: [0.02, 0.015, 0.01],
          anisotropy: 0.4,
          maxDistance: 60,
          sampling: VolumetricFogSamplingValue.uniform,
        },
      })
      .unwrap();
    const eye: [number, number, number] = [0, 0.5, 2];
    const target: [number, number, number] = [0, 0, -4];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
          },
        },
        { component: GlobalTransform, data: {} },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 200 }),
            postProcessing: true,
            antialias: ANTIALIAS_TSR,
            exposureMode: CAMERA_EXPOSURE_MODE_AUTO_UE,
            clearColor: new Float32Array([0.02, 0.02, 0.03, 1]),
          },
        },
        { component: AmbientOcclusion, data: { enabled: true, radius: 1.0, intensity: 1.2 } },
        {
          component: ScreenSpaceReflection,
          data: { maxDistance: 20, thickness: 0.1, maxRoughness: 0.6 },
        },
        { component: DepthOfField, data: { focusDistance: 6, fStop: 2.8, maxRadiusPixels: 8 } },
      )
      .unwrap();
    propagateTransforms(world);

    const { bytes, inspection } = await renderWorldThroughWorkerBridgeDetailed(world, assets, {
      frames: 2,
      checkReplica(replica) {
        const [row] = replica.query({ read: [DirectionalLight] }).unwrap();
        if (!row) throw new Error('Missing published directional light');
        const received = row.get(DirectionalLight);
        const source = world.get(sunEnt, DirectionalLight).unwrap();
        for (const field of [
          'lightShaftOcclusion',
          'occlusionMaskDarkness',
          'occlusionDepthRange',
          'lightShaftBloom',
          'bloomScale',
          'bloomThreshold',
          'bloomMaxBrightness',
          'bloomTint',
          'lightShaftOverrideDirection',
        ] as const) {
          expect(received[field], field).toEqual(source[field]);
        }
      },
    });
    const passes =
      (inspection as unknown as { readonly perFramePassNames?: readonly string[] })
        .perFramePassNames ?? [];
    expect(passes.some((p) => p.includes('atmosphere'))).toBe(true);
    expect(passes.some((p) => p.includes('ssao') || p.includes('gtao'))).toBe(true);
    expect(passes.some((p) => p.includes('ssr'))).toBe(true);
    expect(passes.some((p) => p.includes('auto-exposure'))).toBe(true);
    expect(passes.some((p) => p.includes('tsr'))).toBe(true);
    expect(passes).toContain('light-shaft-occlusion-blur-2');
    expect(passes).toContain('light-shaft-bloom-apply');
    expect(inspection).toMatchObject({
      lightShafts: {
        occlusion: {
          status: 'active',
          consumers: { atmosphere: true, volumetricFog: true },
        },
        bloom: { status: 'active', activeLightCount: 1, exposureSource: 'auto' },
      },
    });
    expect(passes.some((p) => p.includes('volume-inject') || p.includes('volume-integrate'))).toBe(
      true,
    );
    let nonZero = 0;
    for (let i = 0; i < bytes.length; i += 4) {
      if ((bytes[i] ?? 0) + (bytes[i + 1] ?? 0) + (bytes[i + 2] ?? 0) > 15) nonZero++;
    }
    expect(nonZero).toBeGreaterThan(200);
  }, 60_000);

  it('bridges PlanarReflection, ReflectionProbe, ProjectedDecal, OIT, and Subsurface through Worker bridge on Metal GPU', async () => {
    const runDecalScene = async (withDecal: boolean) => {
      const assets = new AssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });

      const boxMesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
      const whiteMat = assets
        .create(
          Materials.standard({
            baseColor: [0.45, 0.45, 0.45, 1],
            roughness: 0.8,
            metallic: 0,
            profileShapeMm: [2.0, 0.8, 0.4],
            scatterMask: 0.6,
          }),
        )
        .unwrap();
      const translucentMat = assets
        .create(
          Materials.standard({
            baseColor: [0.1, 0.4, 0.95, 0.45],
            roughness: 0.2,
            metallic: 0,
            renderState: {
              blend: {
                color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
                alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
              },
              depthWriteEnabled: false,
            },
            queue: 3000,
          }),
        )
        .unwrap();
      // Wall/receiver centered at z = -3
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -3], scale: [6, 6, 0.5] } },
          { component: GlobalTransform, data: {} },
          { component: MeshFilter, data: { assetHandle: boxMesh } },
          { component: MeshRenderer, data: { materials: [whiteMat] } },
        )
        .unwrap();
      // Translucent OIT cube off to the side
      world
        .spawn(
          { component: Transform, data: { pos: [2.2, 0.5, -1.5], scale: [1, 1, 1] } },
          { component: GlobalTransform, data: {} },
          { component: MeshFilter, data: { assetHandle: boxMesh } },
          { component: MeshRenderer, data: { materials: [translucentMat] } },
        )
        .unwrap();
      if (withDecal) {
        const decalMat = assets.create(Materials.decal({ baseColor: [1, 0.05, 0.05, 1] })).unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, -2.75], scale: [2.5, 2.5, 1.5] } },
            { component: GlobalTransform, data: {} },
            {
              component: ProjectedDecal,
              data: { material: decalMat, opacity: 1, colorOpacity: 1 },
            },
          )
          .unwrap();
      }
      world
        .spawn(
          { component: Transform, data: { pos: [0, 1, -1] } },
          { component: GlobalTransform, data: {} },
          { component: ReflectionProbe, data: { halfExtents: [10, 10, 10], resolution: 32 } },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, -0.3, -0.95]),
            color: new Float32Array([1, 1, 1]),
            intensity: 1.5,
            castShadow: false,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.3, 0.3, 0.3]), intensity: 0.25 },
        })
        .unwrap();
      const eye: [number, number, number] = [0, 0.2, 1.5];
      const target: [number, number, number] = [0, 0, -3];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
            },
          },
          { component: GlobalTransform, data: {} },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 100 }),
              transparency: TRANSPARENCY_WEIGHTED_BLENDED,
              clearColor: new Float32Array([0.05, 0.05, 0.05, 1]),
            },
          },
          {
            component: PlanarReflection,
            data: { normal: new Float32Array([0, 1, 0]), distance: -2, resolutionScale: 0.5 },
          },
        )
        .unwrap();
      propagateTransforms(world);
      return renderWorldThroughWorkerBridgeDetailed(world, assets, { frames: 2 });
    };

    const baseline = await runDecalScene(false);
    const withDecal = await runDecalScene(true);
    const frameW =
      (withDecal.inspection as unknown as { readonly frame?: { readonly width?: number } }).frame
        ?.width ?? 64;
    const frameH =
      (withDecal.inspection as unknown as { readonly frame?: { readonly height?: number } }).frame
        ?.height ?? 64;
    const centerIdx = (Math.floor(frameH / 2) * frameW + Math.floor(frameW / 2)) * 4;
    const baseRedDominance =
      (baseline.bytes[centerIdx] ?? 0) - (baseline.bytes[centerIdx + 2] ?? 0);
    const decalRedDominance =
      (withDecal.bytes[centerIdx] ?? 0) - (withDecal.bytes[centerIdx + 2] ?? 0);
    const passes =
      (withDecal.inspection as unknown as { readonly perFramePassNames?: readonly string[] })
        .perFramePassNames ?? [];
    // ProjectedDecal must visibly tint the center of the white wall red through the Worker bridge.
    expect(
      decalRedDominance,
      `base=[${baseline.bytes[centerIdx]},${baseline.bytes[centerIdx + 1]},${baseline.bytes[centerIdx + 2]}] decal=[${withDecal.bytes[centerIdx]},${withDecal.bytes[centerIdx + 1]},${withDecal.bytes[centerIdx + 2]}] passes=${JSON.stringify(passes)}`,
    ).toBeGreaterThan(baseRedDominance + 40);
    const baselinePasses =
      (baseline.inspection as unknown as { readonly perFramePassNames?: readonly string[] })
        .perFramePassNames ?? [];
    expect(baselinePasses).toContain('standard-forward-opaque');
    expect(baselinePasses).not.toContain('decal-project');
    expect(passes.filter((p) => p === 'decal-project')).toHaveLength(1);
    expect(passes.filter((p) => p === 'forward-screen-compose')).toHaveLength(1);
    const projection = passes.indexOf('decal-project');
    const compose = passes.indexOf('forward-screen-compose');
    expect(projection).toBeGreaterThanOrEqual(0);
    expect(compose).toBeGreaterThan(projection);
    expect(passes.indexOf('standard-forward-opaque')).toBeGreaterThan(compose);
    expect(passes).not.toContain('decal-apply');
    expect(passes.some((p) => p.includes('oit'))).toBe(true);

    // Deferred Subsurface Diffusion through Worker bridge (separate from ReflectionProbe per contract)
    const sssAssets = new AssetRegistry();
    sssAssets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const sssWorld = new World({ assets: sssAssets });
    const sssMesh = sssAssets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const sssMat = sssAssets
      .create(
        Materials.standard({
          baseColor: [0.85, 0.65, 0.55, 1],
          roughness: 0.5,
          metallic: 0,
          profileShapeMm: [2.4, 0.9, 0.4],
          scatterMask: 0.75,
        }),
      )
      .unwrap();
    sssWorld
      .spawn(
        { component: Transform, data: { pos: [0, 0, -3], scale: [2, 2, 2] } },
        { component: GlobalTransform, data: {} },
        { component: MeshFilter, data: { assetHandle: sssMesh } },
        { component: MeshRenderer, data: { materials: [sssMat] } },
      )
      .unwrap();
    sssWorld
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0, -0.3, -0.95]),
          color: new Float32Array([1, 1, 1]),
          intensity: 2.0,
          castShadow: false,
        },
      })
      .unwrap();
    sssWorld
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, 0.2, 1.5]),
            quat: quat.fromLookAt(quat.create(), [0, 0.2, 1.5], [0, 0, -3], [0, 1, 0]),
          },
        },
        { component: GlobalTransform, data: {} },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 100 }),
            clearColor: new Float32Array([0.05, 0.05, 0.05, 1]),
          },
        },
      )
      .unwrap();
    propagateTransforms(sssWorld);
    const sssResult = await renderWorldThroughWorkerBridgeDetailed(sssWorld, sssAssets, {
      frames: 1,
      renderPath: 'deferred',
    });
    const sssPasses =
      (sssResult.inspection as unknown as { readonly perFramePassNames?: readonly string[] })
        .perFramePassNames ?? [];
    expect(sssPasses.some((p) => p.includes('subsurface'))).toBe(true);
  }, 60_000);

  it('forwards published RenderFeature (VFX-style extract->plan) payloads through Worker bridge on Metal GPU', async () => {
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });

    const sourceEpoch = 42;
    const greenOverlayWgsl = /* wgsl */ `
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var srcSmp: sampler;
struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> }
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  var out: VsOut;
  out.pos = vec4<f32>(p[vid], 0.0, 1.0);
  out.uv = p[vid] * 0.5 + 0.5;
  return out;
}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let base = textureSample(srcTex, srcSmp, in.uv);
  return vec4<f32>(base.r * 0.1, 0.95, base.b * 0.1, 1.0);
}
`;
    const publishedFeature: RenderFeature<{ readonly active: boolean; readonly epoch: number }> = {
      identity: 'test.worker-published-vfx-like-feature',
      inactiveSourceData: { active: false, epoch: 0 },
      extract: () => ok({ active: true, epoch: sourceEpoch }),
      plan: (data) => {
        if (!data.active) return ok({ work: [], sourceFeedback: { epoch: 0 } });
        return ok({
          sourceFeedback: { epoch: data.epoch },
          work: [
            {
              scope: { view: 'main' },
              placement: 'post',
              resources: [
                {
                  kind: 'fullscreen-program',
                  name: 'green-tint',
                  stage: 'after-output',
                  source: greenOverlayWgsl,
                  vertexEntry: 'vs_main',
                  fragmentEntry: 'fs_main',
                },
              ],
              passes: [],
            },
          ],
        });
      },
    };

    const eye: [number, number, number] = [0, 0, 5];
    const target: [number, number, number] = [0, 0, 0];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
          },
        },
        { component: GlobalTransform, data: {} },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 100 }),
            clearColor: new Float32Array([0.1, 0.05, 0.1, 1]),
          },
        },
      )
      .unwrap();
    propagateTransforms(world);

    const { bytes, submittedFeatures } = await renderWorldThroughWorkerBridgeDetailed(
      world,
      assets,
      {
        features: [publishedFeature],
      },
    );
    const centerIdx = (32 * 64 + 32) * 4;
    expect(bytes[centerIdx + 1] ?? 0).toBeGreaterThan(180);
    expect(bytes[centerIdx] ?? 255).toBeLessThan(60);
    const fb = submittedFeatures.find((f) => f.identity === publishedFeature.identity);
    expect(fb?.feedback).toEqual({ epoch: 42 });
  }, 60_000);
});
