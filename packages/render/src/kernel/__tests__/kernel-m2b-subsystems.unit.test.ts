// Wave M2B-3 unit tests for Terrain LOD & Material-IDs and EcsSubsystemsSync:
//   - Terrain per-section camera-distance LOD + 4-neighbor crack-free invariant (|Δlod| <= 1)
//   - Terrain multi-layer dominant material-ID extraction
//   - EcsSubsystemsSync auto-wiring for WaterAdvanced, VolumetricCloud, SubsurfaceScatter,
//     WBOIT, StereoCamera (side-by-side / top-bottom / anaglyph), and PCSS contact shadows.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  kernelMat4Perspective,
  type OitCompositeState,
  ok,
  resolveOitWeightFormat,
  type ShaderProgramId,
  type StereoCompositeRuntimeParams,
  type SubsurfaceScatterRuntimeParams,
  type TextureId,
  type WaterAdvancedRuntimeParams,
} from '@forgeax/engine-render-kernel';
import { Transform, WaterBodyInstance } from '@forgeax/engine-scene';
import {
  type AssetKind,
  type MaterialAsset,
  RenderQueue,
  type TerrainAsset,
  type WaterBodyAsset,
} from '@forgeax/engine-types';
import { waterAssetDecoderContributions } from '@forgeax/engine-water';
import { describe, expect, it } from 'vitest';
import type { CloudKernelLayer } from '../../cloud/kernel-feature';
import {
  Camera,
  perspective,
  TRANSPARENCY_SORTED,
  TRANSPARENCY_WEIGHTED_BLENDED,
} from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { DirectionalShadowFilterValue } from '../../components/directional-shadow-filter';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { StereoCamera, StereoLayoutValue } from '../../components/stereo-camera';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { Materials } from '../../materials';
import { extractMaterialStencilMeta } from '../ecs-material-variants-sync';
import {
  collectOitClaimedEntities,
  EcsSubsystemsSync,
  type SubsystemsFrameContext,
  type SubsystemsHostAdapter,
} from '../ecs-subsystems-sync';
import { MaterialUseIndex } from '../material-use-index';

function _makeMultiSectionTerrainAsset(
  layerMaterials: readonly [unknown, unknown, unknown],
): TerrainAsset {
  const sub = 16; // power-of-two 2..128
  const cols = 46; // 3x3 sections of 15 quads each: (46 - 1) % (16 - 1) === 0
  const rows = 46;
  const heights = new Float32Array(cols * rows);
  const weights = new Float32Array(cols * rows * 3);
  for (let z = 0; z < rows; z++) {
    for (let x = 0; x < cols; x++) {
      const idx = z * cols + x;
      heights[idx] = Math.sin(x * 0.15) * Math.cos(z * 0.15);
      // Partition terrain into 3 dominant material regions.
      if (x < 15) {
        weights[idx * 3] = 0.85;
        weights[idx * 3 + 1] = 0.15;
      } else if (x < 30) {
        weights[idx * 3 + 1] = 0.9;
        weights[idx * 3 + 2] = 0.1;
      } else {
        weights[idx * 3 + 2] = 1.0;
      }
    }
  }
  const sections = [];
  for (let gz = 0; gz < 3; gz++) {
    for (let gx = 0; gx < 3; gx++) {
      sections.push({ x: gx * 15, z: gz * 15 });
    }
  }
  return {
    kind: 'terrain',
    columns: cols,
    rows,
    spacing: 1,
    subsectionVertices: sub,
    heights,
    weights,
    sections,
    layers: [
      { material: layerMaterials[0] as never, blend: 'weight' },
      { material: layerMaterials[1] as never, blend: 'weight' },
      { material: layerMaterials[2] as never, blend: 'weight' },
    ],
  } as unknown as TerrainAsset;
}

function makeOceanBodyAsset(baseHeightM: number): WaterBodyAsset {
  const mkPt = (inputKey: number, x: number, z: number) => ({
    inputKey,
    interpolationMode: 'linear' as const,
    rotationQuat: [0, 0, 0, 1] as const,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 8,
    depthM: 4,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  return {
    kind: 'water-body',
    type: 'ocean',
    spline: {
      closed: true,
      points: [mkPt(0, -16, -16), mkPt(1, 16, -16), mkPt(2, 16, 16), mkPt(3, -16, 16)],
      interpolationVersion: 'water-spline/2',
    },
    baseHeightM,
    overlapPriority: 0,
    maxWaveHeightM: 0.4,
    surfaceMaterialGuid: '00000000-0000-0000-0000-000000000001',
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-16, -16],
      [16, -16],
      [16, 16],
      [-16, 16],
    ],
    oceanExtentM: [64, 64],
    oceanCenterM: [0, 0],
  };
}

function makeMockAssets() {
  let nextTexId = 500;
  const assets = {
    createTexture() {
      return ok(nextTexId++ as TextureId);
    },
    destroyTexture() {},
  } as unknown as KernelAssetApi & KernelOwnedAssetApi;
  return assets;
}

function makeMockHost() {
  let waterParams: WaterAdvancedRuntimeParams | undefined;
  let cloudParams: CloudKernelLayer | undefined;
  let sssParams: SubsurfaceScatterRuntimeParams | undefined;
  let oitState: OitCompositeState = {
    enabled: false,
    eligibleCount: 0,
    r16floatRenderable: true,
    hdrFormat: 'rgba16float',
  };
  let stereoParams: StereoCompositeRuntimeParams | undefined;
  let leftEyeCaptures = 0;
  const toggles: { name: string; enabled: boolean }[] = [];

  const dummyFeature = (name: string) => ({
    name,
    stage: 'post-process' as const,
    enabled: true,
    install: () => ok(undefined),
  });

  const host: SubsystemsHostAdapter = {
    outputFormat: 'rgba8unorm',
    enableWaterAdvanced() {
      return ok({
        feature: dummyFeature('kernel.water-advanced'),
        featureName: 'kernel.water-advanced',
        setParams(p) {
          waterParams = p;
        },
        dispose() {},
      });
    },
    enableCloudLayer() {
      return ok({
        feature: dummyFeature('kernel.volumetric-cloud'),
        shadowFeature: dummyFeature('kernel.volumetric-cloud.shadow'),
        setLayer(layer) {
          cloudParams = layer;
          return ok(undefined);
        },
        resetHistory() {},
        inspect() {
          return {
            active: cloudParams !== undefined,
            medium: cloudParams?.medium,
            traceSize: [0, 0] as const,
            historyUsed: false,
            historyResets: 0,
            frames: 0,
            shadow: undefined,
          };
        },
        dispose() {},
      });
    },
    resolveCloudTexture() {
      return undefined;
    },
    surfaceCloudShadow: true,
    enableSubsurfaceScatter() {
      return ok({
        feature: dummyFeature('kernel.subsurface-scatter'),
        featureName: 'kernel.subsurface-scatter',
        setParams(p) {
          sssParams = p;
        },
        dispose() {},
      });
    },
    enableOit(options) {
      const hdrFormat = options?.hdrFormat ?? 'rgba16float';
      const r16floatRenderable = options?.r16floatRenderable ?? true;
      const weightFormat = resolveOitWeightFormat(r16floatRenderable);
      oitState = {
        enabled: options?.enabled ?? false,
        eligibleCount: 0,
        r16floatRenderable,
        hdrFormat,
      };
      return ok({
        feature: dummyFeature('kernel.oit'),
        featureName: 'kernel.oit',
        compositeShader: 1 as ShaderProgramId,
        weightFormat,
        hdrFormat,
        setState(next) {
          oitState = { ...next };
        },
        getState() {
          return Object.freeze({ ...oitState });
        },
        clear() {
          oitState = { ...oitState, enabled: false, eligibleCount: 0 };
        },
        dispose() {},
      });
    },
    enableStereoComposite() {
      return ok({
        feature: dummyFeature('kernel.stereo-composite'),
        featureName: 'kernel.stereo-composite',
        setParams(p) {
          stereoParams = p;
        },
        dispose() {},
      });
    },
    setFeatureEnabled(name, enabled) {
      toggles.push({ name, enabled });
      return true;
    },
    renderLeftEyeCapture() {
      leftEyeCaptures += 1;
      return ok({ frameId: leftEyeCaptures });
    },
  };

  return {
    host,
    toggles,
    getState: () => ({
      waterParams,
      cloudParams,
      sssParams,
      oitState,
      stereoParams,
      leftEyeCaptures,
    }),
  };
}

/** The index `EcsSceneSource` maintains, built here for a world it never synchronized. */
function indexMaterialUse(world: World): MaterialUseIndex {
  const index = new MaterialUseIndex();
  world
    .query({ read: [MeshRenderer] })
    .unwrap()
    .forEach((row) => {
      index.set(row.entity, row.get(MeshRenderer).materials);
    });
  return index;
}

function makeFrameCtx(
  materialUse: MaterialUseIndex,
  oitClaimedEntities?: ReadonlySet<EntityHandle>,
): SubsystemsFrameContext {
  const proj = kernelMat4Perspective(Math.PI / 3, 1, 0.1, 100, new Float32Array(16));
  const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1]);
  return {
    width: 128,
    height: 128,
    camera: {
      viewProj: new Float32Array(proj),
      view,
      proj,
      position: [0, 0, 5],
      clearColor: [0, 0, 0, 1],
    },
    lights: [],
    envBinding: {},
    materialUse,
    oitClaimedEntities,
  };
}

describe('Terrain LOD & Material-IDs + EcsSubsystemsSync (Wave M2B-3)', () => {
  it('auto-wires WaterAdvanced, VolumetricCloud, Subsurface, OIT, Stereo, and PCSS from ECS', () => {
    const assets = new AssetRegistry();
    for (const contribution of waterAssetDecoderContributions)
      assets.installDecoder(contribution.kind as AssetKind<unknown>, contribution.decoder);
    const world = new World({ assets });
    const mockAssets = makeMockAssets();
    const { host, getState } = makeMockHost();
    const sync = new EcsSubsystemsSync();

    const waterHandle = assets.create(makeOceanBodyAsset(1.25)).unwrap();
    const boxHandle = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const sssMat = assets
      .create(
        Materials.standard({
          baseColor: [0.9, 0.7, 0.6, 1],
          roughness: 0.5,
          profileShapeMm: [2.4, 1.1, 0.5],
          scatterMask: 0.65,
        }),
      )
      .unwrap();
    const alphaMat = assets
      .create(
        Materials.standard({
          baseColor: [1, 0.2, 0.1, 0.5],
          alphaMode: 'preserve',
        }),
      )
      .unwrap();

    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0.25, 0]) } },
        { component: WaterBodyInstance, data: { body: waterHandle } },
      )
      .unwrap();
    world
      .spawn({
        component: VolumetricCloudLayer,
        data: {
          enabled: true,
          bottomMeters: 1200,
          thicknessMeters: 3000,
          coverageBias: 0.25,
        },
      })
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([-0.3, -0.8, -0.5]),
          color: new Float32Array([1, 0.95, 0.9]),
          intensity: 3.0,
          castShadow: true,
          shadowFilter: DirectionalShadowFilterValue.pcssHigh,
          sourceAngle: 2.0,
        },
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([-1, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: boxHandle } },
        { component: MeshRenderer, data: { materials: [sssMat] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([1, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: boxHandle } },
        { component: MeshRenderer, data: { materials: [alphaMat] } },
      )
      .unwrap();
    const camEntity = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 5]) } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
            transparency: TRANSPARENCY_WEIGHTED_BLENDED,
          },
        },
        {
          component: StereoCamera,
          data: {
            eyeSeparation: 0.08,
            convergence: 8,
            layout: StereoLayoutValue.anaglyph,
            swapEyes: true,
          },
        },
      )
      .unwrap();

    // As the render host does: claimed entities leave the scene source and its index.
    const claimed = collectOitClaimedEntities(world);
    const materialUse = indexMaterialUse(world);
    for (const entity of claimed ?? []) materialUse.remove(entity);
    // Material-driven features read the index: no frame walks every MeshRenderer row.
    const meshRendererQueries: unknown[] = [];
    const query = world.query.bind(world);
    world.query = ((spec: Parameters<World['query']>[0]) => {
      const named = [...(spec.read ?? []), ...(spec.write ?? [])] as readonly unknown[];
      if (named.includes(MeshRenderer)) meshRendererQueries.push(spec);
      return query(spec);
    }) as World['query'];
    const rightCam = sync.sync(world, mockAssets, host, makeFrameCtx(materialUse, claimed));
    expect(meshRendererQueries).toEqual([]);
    const st = getState();
    const status = sync.getStatus();

    expect(status.waterAdvancedActive).toBe(true);
    expect(status.waterLevel).toBeCloseTo(1.5, 4);
    expect(st.waterParams?.active).toBe(true);

    expect(status.volumetricCloudActive).toBe(true);
    expect(st.cloudParams?.bottomMeters).toBe(1200);
    expect(st.cloudParams?.coverageBias).toBeCloseTo(0.25, 4);
    expect(st.cloudParams?.medium).toBe('procedural');
    expect(status.volumetricCloud.issue).toBeUndefined();

    expect(status.subsurfaceActive).toBe(true);
    expect(st.sssParams?.active).toBe(true);

    expect(status.oitActive).toBe(true);
    expect(status.oitRequestedMode).toBe('weighted-blended');
    expect(status.oitAccumulatedDrawCount).toBe(1);
    expect(status.oitEligibleCount).toBe(1);
    expect(status.oitSortedDrawCount).toBe(0);
    expect(status.oitTriangleCount).toBe(0); // zero CPU triangle flattening
    expect(status.oitWeightFormat).toBe('r16float');
    expect(st.oitState).toMatchObject({
      enabled: true,
      eligibleCount: 1,
      r16floatRenderable: true,
      hdrFormat: 'rgba16float',
    });

    expect(status.pcssActive).toBe(true);

    expect(status.stereoActive).toBe(true);
    expect(st.leftEyeCaptures).toBe(1);
    expect(st.stereoParams?.layout).toBe(2); // anaglyph
    expect(st.stereoParams?.swapEyes).toBe(true);
    // Main display camera shifted to right eye (+0.04 on X).
    expect(rightCam.position[0]).toBeCloseTo(0.04, 4);

    // Switching transparency back to sorted clears OIT cleanly.
    const cam = world.get(camEntity, Camera).unwrap();
    world.set(camEntity, Camera, { ...cam, transparency: TRANSPARENCY_SORTED }).unwrap();
    expect(collectOitClaimedEntities(world)).toBeUndefined();
    // Nothing is claimed now, so the scene source renders and indexes every entity.
    const sortedUse = indexMaterialUse(world);
    meshRendererQueries.length = 0;
    sync.sync(world, mockAssets, host, makeFrameCtx(sortedUse));
    expect(meshRendererQueries).toEqual([]);
    expect(sync.getStatus().oitActive).toBe(false);
    expect(sync.getStatus().oitRequestedMode).toBe('sorted');
    expect(sync.getStatus().oitAccumulatedDrawCount).toBe(0);
    expect(sync.getStatus().oitEligibleCount).toBe(0);
    expect(sync.getStatus().oitSortedDrawCount).toBe(1);
    expect(sync.getStatus().oitTriangleCount).toBe(0);
    expect(getState().oitState).toMatchObject({ enabled: false, eligibleCount: 0 });

    sync.dispose(mockAssets);
  });

  it('extracts stencil metadata and distinguishes WBOIT-claimed vs additive entities', () => {
    const plain = Materials.standard({ baseColor: [1, 1, 1, 1] });
    expect(extractMaterialStencilMeta(plain)).toBeUndefined();

    const writer: MaterialAsset = {
      kind: 'material',
      passes: [
        {
          name: 'Forward',
          program: { module: 'forgeax::default-standard-pbr' },
          renderState: {
            stencilWriteMask: 0xff,
            stencil: { compare: 'always', passOp: 'replace' },
            queue: RenderQueue.Geometry as number,
            stencilReference: 1,
          },
        },
      ],
      values: { baseColor: [0.5, 0.5, 0.5, 1] },
    };
    const writerMeta = extractMaterialStencilMeta(writer);
    expect(writerMeta).toBeDefined();
    expect(writerMeta?.stencilRef).toBe(1);
    expect(writerMeta?.isTestOverlay).toBe(false);
    expect(writerMeta?.depthStencil.format).toBe('depth24plus-stencil8');
    expect(writerMeta?.depthStencil.stencilFront?.passOp).toBe('replace');

    const overlay: MaterialAsset = {
      kind: 'material',
      passes: [
        {
          name: 'ForwardOutline',
          program: { module: 'forgeax::default-unlit' },
          renderState: {
            stencilReadMask: 0xff,
            stencil: { compare: 'not-equal' },
            depthWriteEnabled: false,
            queue: (RenderQueue.Geometry as number) + 1,
            stencilReference: 1,
          },
        },
      ],
      values: { baseColor: [0.04, 0.28, 0.26, 1] },
    };
    const overlayMeta = extractMaterialStencilMeta(overlay);
    expect(overlayMeta?.isTestOverlay).toBe(true);
    expect(overlayMeta?.depthStencil.depthWriteEnabled).toBe(false);
    expect(overlayMeta?.depthStencil.stencilFront?.compare).toBe('not-equal');

    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const straightMat = assets
      .create(
        Materials.unlit([1, 0, 0, 0.5], {
          renderState: {
            blend: {
              color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          },
        }),
      )
      .unwrap();
    const additiveMat = assets
      .create(
        Materials.unlit([0.25, 0, 0, 1], {
          renderState: {
            depthWriteEnabled: false,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          },
        }),
      )
      .unwrap();

    const straightEntity = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [straightMat] } },
      )
      .unwrap();
    const additiveEntity = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 1]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [additiveMat] } },
      )
      .unwrap();
    const camEntity = world
      .spawn({
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
          transparency: TRANSPARENCY_WEIGHTED_BLENDED,
        },
      })
      .unwrap();

    const claimed = collectOitClaimedEntities(world);
    expect(claimed?.has(straightEntity)).toBe(true);
    expect(claimed?.has(additiveEntity)).toBe(false);

    world.set(camEntity, Camera, { transparency: TRANSPARENCY_SORTED }).unwrap();
    expect(collectOitClaimedEntities(world)).toBeUndefined();
  });
});

describe('EcsSubsystemsSync material reads', () => {
  it('reads a used material once per revision, not once per frame', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const mockAssets = makeMockAssets();
    const { host } = makeMockHost();
    const sync = new EcsSubsystemsSync();
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const translucent = assets
      .create(Materials.standard({ baseColor: [1, 0.2, 0.1, 0.5], alphaMode: 'preserve' }))
      .unwrap();
    world
      .spawn(
        { component: Transform, data: {} },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
        },
      )
      .unwrap();
    const user = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [translucent] } },
      )
      .unwrap();
    // A material read copies the asset: count them.
    let reads = 0;
    const snapshot = assets.snapshot.bind(assets);
    assets.snapshot = ((handle: Parameters<typeof assets.snapshot>[0]) => {
      if (Number(handle) === Number(translucent)) reads++;
      return snapshot(handle);
    }) as typeof assets.snapshot;
    const frame = (materialUse = indexMaterialUse(world)) => {
      sync.sync(world, mockAssets, host, makeFrameCtx(materialUse));
      return sync.getStatus().oitSortedDrawCount;
    };

    for (let i = 0; i < 3; i++) expect(frame()).toBe(1);
    expect(reads).toBe(1);

    // A new revision is read again, and its new value classifies the draw.
    assets.replace(translucent, Materials.standard({ baseColor: [1, 0.2, 0.1, 1] })).unwrap();
    expect(frame()).toBe(0);
    expect(frame()).toBe(0);
    expect(reads).toBe(2);

    // A material no frame uses leaves the cache; using it again reads it again.
    expect(frame(new MaterialUseIndex())).toBe(0);
    world.set(user, MeshRenderer, { materials: [translucent] }).unwrap();
    expect(frame()).toBe(0);
    expect(reads).toBe(3);
    sync.dispose(mockAssets);
  });
});
