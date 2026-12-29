import { World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  Camera,
  CameraView,
  ClippingPlanes,
  DirectionalLight,
  Instances,
  PointLightShadow,
  setActiveCamera,
  Visibility,
  VisibilityStateValue,
  VolumetricFog,
} from '@forgeax/engine-render';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { createCompatInstanceTracker } from '../kernel-compat-extras';
import {
  buildCompatSubmitWorldOptions,
  collectExecutedCompatPassNames,
  createStandardCompatOutputPolicy,
  trackDisplaySubmission,
  worldHasCamera,
} from '../kernel-compat-helpers';
import {
  collectCommittedShadowInfo,
  countExplicitlyHiddenEntities,
  readCommittedCameraFacts,
} from '../kernel-compat-inspection';
import { KernelCompatTargetRegistry } from '../kernel-compat-targets';
import { createCompatTemporalTracker } from '../kernel-compat-temporal';
import { createKernelCompatVolumetricTracker } from '../kernel-compat-volumetric';

function makeRegistry() {
  return new KernelCompatTargetRegistry(
    { setRenderTargetTextureResolver() {} } as never,
    {
      setRenderTargetTextureResolver: () => {},
      createOwnedTexture: () => ok(1),
      destroyOwnedTexture: () => {},
      registerExternalTexture: () => {},
      unregisterExternalTexture: () => {},
      getDefaultAntialias: () => 0,
    } as never,
  );
}

describe('runtime host allocation-reduction boundaries', () => {
  it('keeps immutable empty snapshots stable across unchanged zero/capacity changes and transitions cleanly', () => {
    const instances = createCompatInstanceTracker();
    const world = new World();

    instances.afterDraw(undefined, 8);
    const sUndefined = instances.snapshot();
    instances.afterDraw(undefined, 8);
    expect(instances.snapshot()).toBe(sUndefined);

    instances.afterDraw(world, 64);
    const sEmpty = instances.snapshot();
    instances.afterDraw(world, 64);
    expect(instances.snapshot()).toBe(sEmpty);

    instances.afterDraw(world, 128);
    const sGrown = instances.snapshot();
    expect(sGrown).not.toBe(sEmpty);
    expect(sGrown.instanceCapacity).toBe(128);

    const e = world
      .spawn({ component: Instances, data: { transforms: new Float32Array(16) } })
      .unwrap();
    instances.afterDraw(world, 128);
    expect(instances.snapshot().instanceCollections).toHaveLength(1);
    world.despawn(e).unwrap();
    instances.afterDraw(world, 128);
    expect(instances.snapshot().instanceCollections).toHaveLength(0);

    const temporal = createCompatTemporalTracker();
    temporal.afterDraw(world, 'none', 540, 960, undefined, undefined, {
      viewIdentity: 'camera:1',
      historyVersion: 0,
    });
    const t0 = temporal.snapshot();
    temporal.afterDraw(world, 'none', 540, 960, undefined, undefined, {
      viewIdentity: 'camera:1',
      historyVersion: 0,
    });
    expect(temporal.snapshot()).toBe(t0);
    temporal.afterDraw(world, 'none', 540, 960, undefined, undefined, {
      viewIdentity: 'camera:2',
      historyVersion: 0,
    });
    expect(temporal.snapshot()).not.toBe(t0);
    expect(temporal.snapshot()?.viewIdentity).toBe('camera:2');
    temporal.afterDraw(world, 'taa', 540, 960, undefined, undefined, {
      viewIdentity: 'camera:2',
      historyVersion: 0,
    });
    expect(temporal.snapshot()?.active).toBe(true);
    temporal.afterDraw(world, 'none', 540, 960, undefined, undefined, {
      viewIdentity: 'camera:2',
      historyVersion: 0,
    });
    expect(temporal.snapshot()?.active).toBe(false);
  });

  it('handles volumetric fog, shadows, clipping cameras, and views across empty/dense/rotate/removal', () => {
    const world = new World();
    const vol = createKernelCompatVolumetricTracker();
    expect(vol.needsColdPreparation(world, 1)).toBe(false);
    const fog = world.spawn({ component: VolumetricFog, data: {} }).unwrap();
    expect(vol.needsColdPreparation(world, 1)).toBe(true);
    expect(vol.needsColdPreparation(world, 1)).toBe(false);
    world.despawn(fog).unwrap();
    expect(vol.needsColdPreparation(world, 2)).toBe(false);

    expect(collectCommittedShadowInfo(world)).toEqual({
      retentionCascadeCount: 0,
      directionalCascades: 0,
      pointShadows: 0,
    });
    const dirs = Array.from({ length: 8 }, (_, i) =>
      world
        .spawn({ component: DirectionalLight, data: { castShadow: i % 2 === 0, cascadeCount: 2 } })
        .unwrap(),
    );
    const pt = world.spawn({ component: PointLightShadow, data: {} }).unwrap();
    expect(collectCommittedShadowInfo(world)).toEqual({
      retentionCascadeCount: 8,
      directionalCascades: 2,
      pointShadows: 1,
    });
    world.despawn(pt).unwrap();
    for (const d of dirs) world.despawn(d).unwrap();
    expect(collectCommittedShadowInfo(world)).toEqual({
      retentionCascadeCount: 0,
      directionalCascades: 0,
      pointShadows: 0,
    });

    const camA = world
      .spawn(
        { component: Camera, data: { target: 0, antialias: 0, historyVersion: 1 } },
        {
          component: ClippingPlanes,
          data: {
            count: 1,
            clipShadows: true,
            intersection: false,
            planes: new Float32Array([1, 0, 0, 0, ...new Array(20).fill(0)]),
          },
        },
      )
      .unwrap();
    const camB = world
      .spawn({ component: Camera, data: { target: 0, antialias: 2, historyVersion: 5 } })
      .unwrap();
    setActiveCamera(world, Number(camB));
    const factsB = readCommittedCameraFacts(world, undefined, undefined);
    expect(factsB.viewIdentity).toBe(`camera:${Number(camB)}`);
    expect(factsB.historyVersion).toBe(5);
    expect(factsB.shadowClippingSig).toBe('0:1,0,0,0');
    setActiveCamera(world, Number(camA));
    const factsA = readCommittedCameraFacts(world, undefined, undefined);
    expect(factsA.viewIdentity).toBe(`camera:${Number(camA)}`);
    expect(factsA.historyVersion).toBe(1);

    const reg = makeRegistry();
    const emptyA = reg.inspectCameraViews(world, 540, 960, 0, ['main'], 0);
    const emptyB = reg.inspectCameraViews(world, 540, 960, 0, ['main'], 0);
    expect(emptyA).toBe(emptyB);
    expect(Object.isFrozen(emptyA)).toBe(true);
    const camView = world
      .spawn(
        { component: Camera, data: { target: 0 } },
        { component: CameraView, data: { enabled: true, order: 0, viewport: [0, 0, 1, 1] } },
      )
      .unwrap();
    expect(worldHasCamera(world)).toBe(true);
    expect(worldHasCamera(undefined)).toBe(false);
    expect(countExplicitlyHiddenEntities(world)).toBe(0);
    const hiddenEntity = world
      .spawn({ component: Visibility, data: { state: VisibilityStateValue.hidden } })
      .unwrap();
    expect(countExplicitlyHiddenEntities(world)).toBe(1);
    world.despawn(hiddenEntity).unwrap();
    expect(countExplicitlyHiddenEntities(world)).toBe(0);
    expect(reg.inspectCameraViews(world, 540, 960, 0, ['main'], 0)).toHaveLength(1);
    world.despawn(camView).unwrap();
    expect(reg.inspectCameraViews(world, 540, 960, 0, ['main'], 0)).toBe(emptyA);
    expect(reg.inspectCameraViews(undefined, 540, 960, 0, [], 0)).toBe(emptyA);
  });

  it('preserves pass normalization, premultipliedAlpha forwarding, and tracker failure semantics', async () => {
    expect(
      collectExecutedCompatPassNames(
        [
          '__compat-capture.skip',
          'pass.camera:7.standard-forward-opaque + __compat-capture.inner + kernel.smaa.edges-pass',
        ],
        { gpuDriven: true },
      ),
    ).toEqual([
      'gpu-driven.view-selection',
      'standard-forward-opaque',
      'main',
      'smaa-area-upload',
      'smaa-search-upload',
      'smaa-edges',
      'forward-display-draws',
    ]);

    const policy = createStandardCompatOutputPolicy();
    policy.premultipliedAlpha = true;
    const opts = buildCompatSubmitWorldOptions({
      width: 540,
      height: 960,
      deviceGeneration: 0,
      deltaSeconds: 1 / 60,
      elapsedSeconds: 0,
      frameId: 7,
      onCameraExtracted: undefined,
      cameraEntity: undefined,
      displayCameraViews: undefined,
      lightFunctionCameraPositions: undefined,
      profile: {
        renderPath: 'forward',
        forwardPrepass: false,
        directOutput: true,
        ibl: false,
        virtualShadowMap: false,
        contactShadows: false,
      } as never,
      maxRenderShortSide: undefined,
      activeDrsScale: 1,
      isDeferred: false,
      hasCompactChannels: false,
      sceneHdrFormat: 'rgba16float',
      geometryLane: 'direct',
      forwardInlineSsr: undefined,
      forwardFullDepthSsao: undefined,
      deferredAo: undefined,
      deferredSsr: undefined,
      forwardScreenShadow: undefined,
      ticketSet: undefined,
      outputPolicy: policy,
      outputColorSpace: 'srgb',
      snapshotCopies: undefined,
      extraReadbacks: undefined,
    });
    expect(opts.premultipliedAlpha).toBe(true);
    expect(opts.geometryLane).toBe('direct');
    expect(opts.sceneHdrFormat).toBe('rgba16float');

    let settledCount = 0;
    const missing = trackDisplaySubmission(
      { finish: () => undefined },
      () => {},
      () => {
        settledCount += 1;
      },
    );
    const missingResult = missing.drain();
    expect(missingResult?.ok).toBe(false);
    expect((await missing.completed).ok).toBe(false);
    expect(settledCount).toBe(1);
    missing.onSettled(() => {
      settledCount += 1;
    });
    expect(settledCount).toBe(2);
  });

  it('supports detached tracker methods across drain, failure, abort, and onSettled', async () => {
    const onFailure = vi.fn();
    let settled = 0;
    const okTicket = trackDisplaySubmission(
      { finish: () => ok({ frameId: 9 } as never) },
      onFailure,
      () => {
        settled += 1;
      },
    );
    const { drain: okDrain, abort: okAbort, onSettled: okOnSettled } = okTicket;
    expect(okDrain()?.ok).toBe(true);
    okAbort({ message: 'ignored' } as never);
    okOnSettled(() => {
      settled += 1;
    });
    expect((await okTicket.completed).ok).toBe(true);
    expect(onFailure).not.toHaveBeenCalled();
    expect(settled).toBe(2);

    const failTicket = trackDisplaySubmission(
      {
        finish: () => {
          throw new Error('detached failure');
        },
      },
      onFailure,
    );
    const { drain: failDrain } = failTicket;
    const failed = failDrain();
    expect(failed?.ok).toBe(false);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(failDrain()).toBe(failed);

    const abortTicket = trackDisplaySubmission({ finish: () => undefined }, onFailure);
    const { abort: doAbort, drain: drainAfterAbort, onSettled: onSettledAbort } = abortTicket;
    let aborted = 0;
    onSettledAbort(() => {
      aborted += 1;
    });
    doAbort({ message: 'cancelled' } as never);
    expect(aborted).toBe(1);
    expect(drainAfterAbort()?.ok).toBe(false);
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('isolates two Worlds under synchronous nested reentrant calls', () => {
    const worldA = new World();
    const worldB = new World();

    // Shadows: worldA has 2 directional shadow lights (cascadeCount 2 + 3 = 5) + 1 point shadow.
    worldA
      .spawn({ component: DirectionalLight, data: { castShadow: true, cascadeCount: 2 } })
      .unwrap();
    worldA
      .spawn({ component: DirectionalLight, data: { castShadow: true, cascadeCount: 3 } })
      .unwrap();
    worldA.spawn({ component: PointLightShadow, data: {} }).unwrap();
    // worldB has 1 directional shadow light (cascadeCount 1), 0 point shadows.
    worldB
      .spawn({ component: DirectionalLight, data: { castShadow: true, cascadeCount: 1 } })
      .unwrap();

    // Visibility: worldA has 2 hidden entities, worldB has 0.
    worldA.spawn({ component: Visibility, data: { state: VisibilityStateValue.hidden } }).unwrap();
    worldA.spawn({ component: Visibility, data: { state: VisibilityStateValue.hidden } }).unwrap();
    worldB.spawn({ component: Visibility, data: { state: VisibilityStateValue.visible } }).unwrap();

    // Cameras + clipping + CameraView.
    const camA = worldA
      .spawn(
        { component: Camera, data: { target: 0, antialias: 2, historyVersion: 7 } },
        {
          component: ClippingPlanes,
          data: {
            count: 1,
            clipShadows: true,
            intersection: true,
            planes: new Float32Array([0, 1, 0, -1, ...new Array(20).fill(0)]),
          },
        },
        { component: CameraView, data: { enabled: true, order: 0, viewport: [0, 0, 1, 1] } },
      )
      .unwrap();
    const camB = worldB
      .spawn({ component: Camera, data: { target: 0, antialias: 1, historyVersion: 99 } })
      .unwrap();
    setActiveCamera(worldA, Number(camA));
    setActiveCamera(worldB, Number(camB));

    // Reenter into worldB from inside worldA's synchronous getFieldValue read.
    const readA = worldA[worldRead];
    const origGetFieldValue = readA.getFieldValue.bind(readA);
    let nestedShadow = false;
    let nestedCam = false;
    let nestedVis = false;
    let nestedView = false;
    readA.getFieldValue = ((entity, component, field) => {
      if (!nestedShadow && component === DirectionalLight) {
        nestedShadow = true;
        expect(collectCommittedShadowInfo(worldB)).toEqual({
          retentionCascadeCount: 1,
          directionalCascades: 1,
          pointShadows: 0,
        });
      } else if (!nestedCam && component === Camera && field === 'antialias') {
        nestedCam = true;
        expect(readCommittedCameraFacts(worldB, undefined, undefined)).toMatchObject({
          historyVersion: 99,
          viewIdentity: `camera:${Number(camB)}`,
          shadowClippingSig: '',
        });
      } else if (!nestedVis && component === Visibility) {
        nestedVis = true;
        expect(countExplicitlyHiddenEntities(worldB)).toBe(0);
      } else if (!nestedView && component === CameraView && field === 'enabled') {
        nestedView = true;
        const innerReg = makeRegistry();
        expect(
          innerReg.prepareDisplayViews(worldB, 320, 180, 'rgba8unorm', 1).unwrap().views,
        ).toEqual([]);
      }
      return origGetFieldValue(entity, component, field);
    }) as typeof readA.getFieldValue;

    try {
      expect(collectCommittedShadowInfo(worldA)).toEqual({
        retentionCascadeCount: 5,
        directionalCascades: 2,
        pointShadows: 1,
      });
      expect(readCommittedCameraFacts(worldA, undefined, undefined)).toMatchObject({
        historyVersion: 7,
        viewIdentity: `camera:${Number(camA)}`,
        shadowClippingSig: '1:0,1,0,-1',
      });
      expect(countExplicitlyHiddenEntities(worldA)).toBe(2);
      const outerReg = makeRegistry();
      const preparedA = outerReg.prepareDisplayViews(worldA, 540, 960, 'rgba8unorm', 1).unwrap();
      expect(preparedA.directCamera).toBe(camA);
      expect(preparedA.views).toEqual([]);
      expect(nestedShadow).toBe(true);
      expect(nestedCam).toBe(true);
      expect(nestedVis).toBe(true);
      expect(nestedView).toBe(true);
    } finally {
      readA.getFieldValue = origGetFieldValue;
    }

    // Reentrancy checks for worldHasCamera and volumetric fog owner check.
    const emptyWorld = new World();
    expect(worldHasCamera(worldA)).toBe(true);
    expect(worldHasCamera(emptyWorld)).toBe(false);
    const volA = createKernelCompatVolumetricTracker();
    const volB = createKernelCompatVolumetricTracker();
    worldA.spawn({ component: VolumetricFog, data: {} }).unwrap();
    expect(volA.needsColdPreparation(worldA, 1)).toBe(true);
    expect(volB.needsColdPreparation(emptyWorld, 1)).toBe(false);
  });
});
