import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  SpotLight,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from '@forgeax/engine-render';
import { describe, expect, it, vi } from 'vitest';
import { countWorldShadowLaneSplit } from '../kernel-compat-extras';
import {
  collectShadowCastersMeta,
  createCompatInspection,
  inspectForwardScreenShadowEligibility,
} from '../kernel-compat-inspection';
import { KernelCompatTargetRegistry } from '../kernel-compat-targets';

it('tracks the first casting direction and live spot changes without a light snapshot', () => {
  const world = new World();
  const first = world
    .spawn({ component: DirectionalLight, data: { castShadow: false, cascadeCount: 4 } })
    .unwrap();
  world
    .spawn({ component: DirectionalLight, data: { castShadow: true, cascadeCount: 2 } })
    .unwrap();
  const spot = world.spawn({ component: SpotLight, data: { castShadow: true } }).unwrap();
  expect(collectShadowCastersMeta(world)).toMatchObject({ directionalCascades: 2, spotShadows: 1 });
  world.set(first, DirectionalLight, { castShadow: true }).unwrap();
  world.set(spot, SpotLight, { castShadow: false }).unwrap();
  expect(collectShadowCastersMeta(world)).toMatchObject({ directionalCascades: 4, spotShadows: 0 });
});

describe('display-only target planning', () => {
  it('does no offscreen or snapshot work without targets or armed requests', () => {
    const registry = new KernelCompatTargetRegistry(
      {} as never,
      {
        setRenderTargetTextureResolver() {},
      } as never,
    );
    const world = new World();
    world.spawn({ component: Camera, data: {} }).unwrap();
    const queries = vi.spyOn(world, 'query');
    const allocate = vi.fn(() => 1);
    const frame = registry.prepareFrame(world, 1280, 720, allocate, 1);
    frame.commit(1, 1);
    expect(frame.offscreenPasses).toHaveLength(0);
    expect(frame.snapshotCopies).toHaveLength(0);
    expect(frame.extraReadbacks).toHaveLength(0);
    expect(frame.cameraViewSnapshotPasses).toHaveLength(0);
    expect(queries).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
    expect(registry.prepareFrame(world, 720, 1280, allocate, 2)).toBe(frame);
  });
});

describe('compat inspection fast-path & shadow lane deduplication', () => {
  it('returns gi directly without querying world or snapshotting assets when fields is ["gi"]', () => {
    const querySpy = vi.fn();
    const snapshotSpy = vi.fn();
    const giDiag = { requestedMode: 'off', effectiveMode: 'off', active: false };
    const result = createCompatInspection({
      state: 'alive',
      surfaceAvailable: true,
      features: [],
      inspectOpts: { fields: ['gi'] },
      host: {
        getGiDiagnostics: () => giDiag,
        inspectGraph: () => {
          throw new Error('inspectGraph should not be called for fields: ["gi"]');
        },
      } as never,
      world: { query: querySpy } as never,
      assets: { snapshot: snapshotSpy } as never,
      profile: { renderPath: 'forward' } as never,
      frameId: 10,
      deviceGeneration: 1,
      graphGeneration: 1,
      width: 1280,
      height: 720,
      backendKind: 'webgpu',
      deviceCaps: undefined,
      frameRetention: {} as never,
      targetRegistry: {} as never,
      textureGeneration: {} as never,
      dynamicGeometryInspection: {} as never,
      ssrIdentity: undefined,
      ssrProbe: undefined,
      captureReflectionFallbackReadback: false,
      staticShadowBudgetBytes: 0,
      staticShadowInvalidationReason: undefined,
      sceneExtras: {} as never,
      temporalSnapshot: undefined,
      committedPerFramePassNames: undefined,
      committedCameraViews: undefined,
      gtaoState: {} as never,
      lastRequestedLane: 'automatic',
    });

    expect((result as unknown as { gi: unknown }).gi).toBe(giDiag);
    expect(querySpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();
  });

  it('deduplicates material handle reads in countWorldShadowLaneSplit across many entities', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const matA = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const matB = assets.create(Materials.standard({ baseColor: [0.5, 0.5, 0.5, 1] })).unwrap();
    const meshHandle = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();

    for (let i = 0; i < 120; i++) {
      world
        .spawn(
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [i % 2 === 0 ? matA : matB] } },
        )
        .unwrap();
    }

    const snapshotSpy = vi.spyOn(assets, 'snapshot');
    const split = countWorldShadowLaneSplit(world, assets, 120);
    expect(split.total).toBe(120);
    expect(split.residual).toBe(0);
    expect(snapshotSpy).toHaveBeenCalledTimes(2);
  });

  it('disables forward-screen-shadow eligibility when an active VolumetricCloudLayer casts surface shadows', () => {
    const world = new World();
    world.spawn({ component: Camera, data: {} }).unwrap();
    const sun = world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [0, -1, 0],
          color: [1, 1, 1],
          intensity: 3,
          castShadow: true,
          castCloudShadows: true,
        },
      })
      .unwrap();
    const cloud = world
      .spawn({
        component: VolumetricCloudLayer,
        data: { enabled: true },
      })
      .unwrap();

    const withCloudShadow = inspectForwardScreenShadowEligibility(
      world,
      { renderPath: 'forward', forwardPrepass: true } as never,
      false,
    );
    expect(withCloudShadow.eligible).toBe(false);
    expect(withCloudShadow.reason).toBe('coverage');

    world.set(sun, DirectionalLight, { castCloudShadows: false }).unwrap();
    const withoutCloudShadow = inspectForwardScreenShadowEligibility(
      world,
      { renderPath: 'forward', forwardPrepass: true } as never,
      false,
    );
    expect(withoutCloudShadow.eligible).toBe(true);
    world.set(sun, DirectionalLight, { castCloudShadows: true }).unwrap();
    world
      .addComponent(cloud, { component: VolumetricCloudRendering, data: { shadowMap: false } })
      .unwrap();
    expect(
      inspectForwardScreenShadowEligibility(
        world,
        { renderPath: 'forward', forwardPrepass: true } as never,
        false,
      ).eligible,
    ).toBe(true);
  });
});

it('allows an explicit screen receiver for skin while respecting forced-off prepass and direct output', () => {
  const world = new World();
  world.spawn({ component: Camera, data: {} }).unwrap();
  world.spawn({ component: MeshRenderer, data: {} }, { component: Skin, data: {} }).unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: { direction: [0, -1, 0], color: [1, 1, 1], intensity: 2, castShadow: true },
    })
    .unwrap();
  const inspect = (extra: Record<string, unknown>) =>
    inspectForwardScreenShadowEligibility(
      world,
      { renderPath: 'forward', ...extra } as never,
      false,
    );
  const screen = { forwardDirectionalShadowReceiver: 'screen' };
  expect(inspect({}).eligible).toBe(false);
  expect(inspect(screen)).toMatchObject({ eligible: true, hasDirectionalShadow: true });
  expect(inspect({ ...screen, forwardPrepass: false }).eligible).toBe(false);
  expect(inspect({ ...screen, directOutput: true }).eligible).toBe(false);
});
