import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  AmbientOcclusion,
  Camera,
  CameraView,
  ClippingPlanes,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  DynamicResolution,
  Instances,
  MeshRenderer,
  PointLightShadow,
  ScreenSpaceReflection,
  SpotLight,
  setActiveCamera,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine-render';
import type { FrameSubmitReceipt, PendingFrameSubmission } from '@forgeax/engine-render-kernel';
import { GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendCompatShadowPassNames, createCompatInstanceTracker } from '../kernel-compat-extras';
import {
  applyStandardProfileGtao,
  collectExecutedCompatPassNames,
  createCompatGtaoState,
  trackDisplaySubmission,
} from '../kernel-compat-helpers';
import {
  buildCompatCapabilities,
  collectCommittedShadowInfo,
  collectShadowCastersMeta,
  readCommittedCameraFacts,
  resolveCameraAntialiasLabel,
  resolveCompatForwardPassState,
  resolveCompatRasterTemporalUpscaler,
  resolveWorldShadowClippingSignature,
} from '../kernel-compat-inspection';
import { createKernelFrameRetentionTracker } from '../kernel-compat-surface-helpers';
import { KernelCompatTargetRegistry } from '../kernel-compat-targets';

describe('compat host allocation reduction invariants', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('matches directional and point shadow metadata without querying unused families', () => {
    const world = new World();
    const first = world
      .spawn({ component: DirectionalLight, data: { castShadow: false, cascadeCount: 4 } })
      .unwrap();
    world
      .spawn({ component: DirectionalLight, data: { castShadow: true, cascadeCount: 2 } })
      .unwrap();
    world.spawn({ component: PointLightShadow, data: {} }).unwrap();
    world.spawn({ component: SpotLight, data: { castShadow: true } }).unwrap();

    const full = collectShadowCastersMeta(world);
    const committed = collectCommittedShadowInfo(world);
    expect(committed).toEqual({
      retentionCascadeCount: 2,
      directionalCascades: full.directionalCascades,
      pointShadows: full.pointShadows,
    });

    world.set(first, DirectionalLight, { castShadow: true }).unwrap();
    expect(collectCommittedShadowInfo(world)).toEqual({
      retentionCascadeCount: 6,
      directionalCascades: 4,
      pointShadows: 1,
    });

    world.despawn(first).unwrap();
    expect(collectCommittedShadowInfo(world)).toEqual({
      retentionCascadeCount: 2,
      directionalCascades: 2,
      pointShadows: 1,
    });
  });

  it('reads primary and ACTIVE_CAMERA_KEY temporal facts in one scan', () => {
    const world = new World();
    const camA = world
      .spawn(
        { component: Camera, data: { target: 0, antialias: 2, historyVersion: 3 } },
        {
          component: ClippingPlanes,
          data: {
            count: 1,
            clipShadows: true,
            intersection: true,
            planes: new Float32Array([0, 1, 0, -2, ...new Array(20).fill(0)]),
          },
        },
      )
      .unwrap();
    const camB = world
      .spawn({ component: Camera, data: { target: 0, antialias: 1, historyVersion: 9 } })
      .unwrap();
    setActiveCamera(world, Number(camB));

    const combined = readCommittedCameraFacts(world, undefined, undefined);
    expect(combined.antialiasLabel).toBe(resolveCameraAntialiasLabel(world, undefined, undefined));
    expect(combined.shadowClippingSig).toBe(resolveWorldShadowClippingSignature(world, undefined));
    expect(combined.viewIdentity).toBe(`camera:${Number(camB)}`);
    expect(combined.historyVersion).toBe(9);

    const explicitA = readCommittedCameraFacts(world, Number(camA), undefined);
    expect(explicitA.viewIdentity).toBe(`camera:${Number(camA)}`);
    expect(explicitA.historyVersion).toBe(3);
    expect(explicitA.shadowClippingSig).toBe(
      resolveWorldShadowClippingSignature(world, Number(camA)),
    );
  });

  it('skips AO evaluation when suppressed yet honors ECS AmbientOcclusion override', () => {
    const world = new World();
    const querySpy = vi.spyOn(world, 'query');
    const host = {
      setFeatureEnabled: vi.fn(),
      enableGtao: vi.fn(() => ok(undefined)),
      setGtaoParams: vi.fn(),
      invalidateGtaoGraph: vi.fn(),
    };
    const gtaoState = createCompatGtaoState();
    gtaoState.installed = true;
    gtaoState.active = true;

    applyStandardProfileGtao(
      host as never,
      { ...DEFAULT_STANDARD_PROFILE, renderPath: 'forward', forwardPrepass: false },
      gtaoState,
      world,
      true,
    );
    expect(host.setFeatureEnabled).toHaveBeenCalledWith('kernel.gtao', false);
    expect(gtaoState.active).toBe(false);
    expect(querySpy).not.toHaveBeenCalled();

    applyStandardProfileGtao(
      host as never,
      {
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        forwardPrepass: true,
        ambientOcclusion: { enabled: false },
      },
      gtaoState,
      world,
      true,
    );
    expect(host.enableGtao).not.toHaveBeenCalled();
    expect(host.setFeatureEnabled).toHaveBeenCalledTimes(1);

    world.spawn({ component: AmbientOcclusion, data: { enabled: true } }).unwrap();
    applyStandardProfileGtao(
      host as never,
      {
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        forwardPrepass: true,
        ambientOcclusion: { enabled: false },
      },
      gtaoState,
      world,
      true,
    );
    expect(host.setFeatureEnabled).toHaveBeenCalledWith('kernel.gtao', true);
    expect(gtaoState.active).toBe(true);
  });

  it('tracks instance addition, change, replacement, and final removal cleanly', () => {
    const tracker = createCompatInstanceTracker();
    const world = new World();

    tracker.afterDraw(world, 4);
    const empty1 = tracker.snapshot();
    tracker.afterDraw(world, 4);
    expect(empty1.instanceCollections).toBe(tracker.snapshot().instanceCollections);
    expect(empty1.instanceCollections).toEqual([]);
    expect(empty1.instanceCapacity).toBe(64);

    const a = world
      .spawn({ component: Instances, data: { transforms: new Float32Array(16) } })
      .unwrap();
    tracker.afterDraw(world, 4);
    expect(tracker.snapshot().instanceUploadBytes).toBe(64);
    tracker.afterDraw(world, 4);
    expect(tracker.snapshot().instanceUploadBytes).toBe(0);

    const b = world
      .spawn({ component: Instances, data: { transforms: new Float32Array(32) } })
      .unwrap();
    world.despawn(a).unwrap();
    tracker.afterDraw(world, 4);
    expect(tracker.snapshot().instanceUploadBytes).toBe(128);
    expect(tracker.snapshot().instanceCollections).toHaveLength(1);

    world.despawn(b).unwrap();
    tracker.afterDraw(world, 4);
    expect(tracker.snapshot().instanceCollections).toEqual([]);
    expect(tracker.snapshot().instanceUploadBytes).toBe(0);
    expect(tracker.snapshot().instanceCollections).toBe(empty1.instanceCollections);
  });

  it('normalizes merged passes and inserts shadow pass names with deduplication', () => {
    const normalized = collectExecutedCompatPassNames(
      ['standard-shadow-csm-0', 'standard-forward-opaque + skybox', '__compat-capture.probe'],
      { gpuDriven: true },
    );
    expect(normalized).toEqual([
      'gpu-driven.view-selection',
      'standard-shadow-csm-0',
      'standard-forward-opaque',
      'main',
      'skybox',
      'forward-display-draws',
    ]);
    const withShadows = appendCompatShadowPassNames(normalized, 2, 1);
    expect(withShadows.indexOf('shadowCascade0')).toBeLessThan(
      withShadows.indexOf('standard-shadow-csm-0'),
    );
    expect(withShadows.indexOf('point-shadow-0-5')).toBeLessThan(
      withShadows.indexOf('standard-shadow-csm-0'),
    );
    expect(new Set(withShadows).size).toBe(withShadows.length);
  });

  it('aborts pending display submissions without firing onFailure and notifies onSettled once', async () => {
    vi.useFakeTimers();
    const finish = vi.fn<PendingFrameSubmission['finish']>(() => undefined);
    const onFailure = vi.fn();
    const onSettled = vi.fn();
    const ticket = trackDisplaySubmission({ finish }, onFailure);
    ticket.onSettled(onSettled);

    const abortError = new Error('device lost') as never;
    ticket.abort(abortError);
    ticket.abort(abortError);

    expect(onFailure).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(ticket.drain()).toEqual({ ok: false, error: abortError });
    expect(await ticket.completed).toEqual({ ok: false, error: abortError });
    expect(finish).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    const lateListener = vi.fn();
    ticket.onSettled(lateListener);
    expect(lateListener).toHaveBeenCalledTimes(1);

    const finishOk = vi.fn<PendingFrameSubmission['finish']>(() =>
      ok({ frameId: 9 } as FrameSubmitReceipt),
    );
    const settledOk = vi.fn();
    const ticketOk = trackDisplaySubmission({ finish: finishOk });
    ticketOk.onSettled(settledOk);
    expect(ticketOk.drain()?.ok).toBe(true);
    ticketOk.abort(abortError);
    expect(settledOk).toHaveBeenCalledTimes(1);
    expect((await ticketOk.completed).ok).toBe(true);
  });

  it('handles 0, 1, and 6 display views and preserves offscreen camera records', () => {
    const destroyed: number[] = [];
    let nextTex = 1;
    const registry = new KernelCompatTargetRegistry(
      { setRenderTargetTextureResolver() {} } as never,
      {
        setRenderTargetTextureResolver: () => {},
        createOwnedTexture: () => ok(nextTex++),
        destroyOwnedTexture: (id: number) => destroyed.push(id),
        registerExternalTexture: () => {},
        unregisterExternalTexture: () => {},
        getDefaultAntialias: () => 0,
      } as never,
    );
    const world = new World();
    expect(registry.prepareDisplayViews(world, 640, 360, 'rgba8unorm', 1).unwrap()).toEqual({
      views: [],
    });
    expect(registry.inspectCameraViews(world, 640, 360, 1, [], 0)).toEqual([]);

    const cams = Array.from({ length: 6 }, (_, i) =>
      world
        .spawn(
          { component: Camera, data: { target: 0 } },
          {
            component: CameraView,
            data: { enabled: true, order: 6 - i, viewport: [i / 6, 0, 1 / 6, 1] },
          },
        )
        .unwrap(),
    );
    const many = registry.prepareDisplayViews(world, 640, 360, 'rgba8unorm', 2).unwrap();
    expect(many.views).toHaveLength(6);
    const inspectedMany = registry.inspectCameraViews(world, 640, 360, 1, ['main'], 0);
    expect(inspectedMany).toHaveLength(6);
    expect(inspectedMany[0]?.entityKey).toBe(Number(cams[5]));

    for (let i = 1; i < 6; i++) world.despawn(cams[i] as never).unwrap();
    registry.prepareDisplayViews(world, 640, 360, 'rgba8unorm', 3).unwrap();
    expect(destroyed).toHaveLength(5);
    const inspectedOne = registry.inspectCameraViews(world, 640, 360, 1, ['main'], 0);
    expect(inspectedOne).toHaveLength(1);
    expect(inspectedOne[0]?.entityKey).toBe(Number(cams[0]));
    registry.dispose();
  });

  it('computes frustum counts and camera view inspection via narrow reads', () => {
    const registry = new KernelCompatTargetRegistry(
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
    const world = new World();
    const cam = world
      .spawn(
        { component: Camera, data: { target: 0, fov: Math.PI / 3, near: 0.1, far: 20, bloom: 1 } },
        { component: CameraView, data: { enabled: true, viewport: [0, 0, 1, 1] } },
        { component: Transform, data: { pos: [0, 0, 5] } },
        { component: DynamicResolution, data: { minScale: 0.5, maxScale: 1, targetGpuMs: 16.6 } },
        {
          component: ScreenSpaceReflection,
          data: { maxDistance: 10, maxRoughness: 0.6, thickness: 0.1 },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: MeshRenderer, data: { frustumCulled: true } },
        { component: Transform, data: { pos: [0, 0, 0], scale: [1, 1, 1] } },
      )
      .unwrap();
    world
      .spawn(
        { component: MeshRenderer, data: { frustumCulled: true } },
        { component: Transform, data: { pos: [0, 0, 50], scale: [1, 1, 1] } },
      )
      .unwrap();
    world
      .spawn(
        { component: MeshRenderer, data: { frustumCulled: false } },
        { component: Transform, data: { pos: [0, 0, 50], scale: [1, 1, 1] } },
      )
      .unwrap();
    const gtOverride = world
      .spawn(
        { component: MeshRenderer, data: { frustumCulled: true } },
        { component: Transform, data: { pos: [0, 0, 50], scale: [1, 1, 1] } },
      )
      .unwrap();
    propagateTransforms(world);
    const gtMat = new Float32Array(16);
    gtMat[0] = gtMat[5] = gtMat[10] = gtMat[15] = 1;
    gtMat[14] = 0; // placed in front of camera via GlobalTransform
    world.set(gtOverride, GlobalTransform, { world: gtMat }).unwrap();

    registry.recordCameraRendered(world, cam, 640, 360, 1, ['ssr-trace']);
    const [view] = registry.inspectCameraViews(world, 640, 360, 1, ['main'], 0);
    expect(view?.frustum).toEqual({ total: 4, culled: 1 });
    expect(view?.bloom).toMatchObject({ enabled: true, levels: 0, passes: [] });
    expect(view?.ssr).toMatchObject({ enabled: true, active: true, status: 'admitted' });
    expect(view?.dynamicResolution).toMatchObject({ enabled: true, status: 'adaptive' });

    // Switch to orthographic projection and verify culled count still updates without readRow.
    world
      .set(cam, Camera, {
        projection: 1,
        left: -2,
        right: 2,
        bottom: -2,
        top: 2,
        near: 0.1,
        far: 10,
      })
      .unwrap();
    registry.recordCameraRendered(world, cam, 640, 360, 2, ['main']);
    const [orthoView] = registry.inspectCameraViews(world, 640, 360, 1, ['main'], 0);
    expect(orthoView?.frustum).toEqual({ total: 4, culled: 1 });
    expect(orthoView?.ssr).toMatchObject({ enabled: true, active: false, status: 'unavailable' });
    registry.dispose();
  });

  it('keeps resolveCompatRasterTemporalUpscaler identical to buildCompatCapabilities', () => {
    const cases: readonly [
      Parameters<typeof buildCompatCapabilities>[0],
      Parameters<typeof buildCompatCapabilities>[1],
    ][] = [
      [undefined, 'webgpu'],
      [undefined, 'wgpu-webgl2'],
      [
        {
          backendKind: 'webgpu',
          compute: true,
          storageBuffer: true,
          timestampQuery: false,
          timestampPeriodNanoseconds: null,
        },
        'webgpu',
      ],
      [
        {
          backendKind: 'webgpu',
          compute: false,
          storageBuffer: true,
          timestampQuery: false,
          timestampPeriodNanoseconds: null,
        },
        'webgpu',
      ],
      [
        {
          backendKind: 'wgpu-webgl2',
          compute: true,
          storageBuffer: false,
          timestampQuery: false,
          timestampPeriodNanoseconds: null,
        },
        'native-kernel',
      ],
    ];
    for (const [caps, backend] of cases) {
      const built = buildCompatCapabilities(caps, backend).capabilities;
      expect(resolveCompatRasterTemporalUpscaler(caps, backend)).toBe(
        !built.compute || !built.storageTexture,
      );
    }
  });

  it('fast-paths explicit cameraEntityKey reads and falls back cleanly on missing/stale cameras', () => {
    const world = new World();
    const cam = world
      .spawn(
        { component: Camera, data: { target: 0, antialias: 2, historyVersion: 7 } },
        {
          component: ClippingPlanes,
          data: {
            count: 1,
            clipShadows: true,
            intersection: false,
            planes: new Float32Array([1, 0, 0, -1, ...new Array(20).fill(0)]),
          },
        },
      )
      .unwrap();
    const querySpy = vi.spyOn(world, 'query');
    const facts = readCommittedCameraFacts(world, Number(cam), undefined);
    expect(facts.viewIdentity).toBe(`camera:${Number(cam)}`);
    expect(facts.historyVersion).toBe(7);
    expect(facts.shadowClippingSig).toBe('0:1,0,0,-1');
    expect(resolveCameraAntialiasLabel(world, Number(cam), undefined)).toBe(facts.antialiasLabel);
    expect(querySpy).not.toHaveBeenCalled();

    world.despawn(cam).unwrap();
    expect(readCommittedCameraFacts(world, Number(cam), undefined)).toEqual({
      antialiasLabel: 'none',
      shadowClippingSig: '',
      viewIdentity: `camera:${Number(cam)}`,
      historyVersion: 0,
    });
    expect(resolveCameraAntialiasLabel(world, Number(cam), undefined)).toBe('none');
  });

  it('skips screen-shadow eligibility when unsupported and merges SSR checks on WebGPU', () => {
    const world = new World();
    world
      .spawn(
        { component: Camera, data: { target: 0 } },
        {
          component: ScreenSpaceReflection,
          data: { maxDistance: 8, thickness: 0.1, maxRoughness: 0.5 },
        },
      )
      .unwrap();
    world.spawn({ component: DirectionalLight, data: { castShadow: true } }).unwrap();
    const profile = {
      ...DEFAULT_STANDARD_PROFILE,
      renderPath: 'forward' as const,
      forwardPrepass: true,
      ambientOcclusion: { enabled: false },
    };
    const gtaoState = createCompatGtaoState();

    const querySpy = vi.spyOn(world, 'query');
    const unsupported = resolveCompatForwardPassState(world, profile, gtaoState, true, false);
    expect(unsupported.forwardScreenEligibility.eligible).toBe(false);
    expect(unsupported.aoConfirmedOff).toBe(true);
    expect(unsupported.activeFwdSsrRaw).toMatchObject({ enabled: true, maxDistance: 8 });
    expect(querySpy).toHaveBeenCalledTimes(2); // AO + SSR only

    querySpy.mockClear();
    const supported = resolveCompatForwardPassState(world, profile, gtaoState, true, true);
    expect(supported.forwardScreenEligibility.eligible).toBe(true);
    expect(supported.activeFwdSsrRaw).toMatchObject({ enabled: true, maxDistance: 8 });
    const ssrCalls = querySpy.mock.calls.filter((call) => {
      const desc = call[0] as { readonly read?: readonly unknown[] };
      return desc.read?.includes(ScreenSpaceReflection);
    });
    expect(ssrCalls).toHaveLength(1);
  });

  it('normalizes merged passes, camera prefixes, captures, and context-sensitive pass aliases', () => {
    expect(
      collectExecutedCompatPassNames(
        [
          '__compat-capture.probe',
          'view.camera:42.standard-gbuffer + __compat-capture.mid + view.camera:42.standard-transmission-copy-1',
          'standard-transmission-mipgen-1',
          'standard-forward-transparent',
          'single-layer-medium-color',
          'kernel.ssr.trace',
          'kernel.smaa.edges-pass',
        ],
        { gpuDriven: true },
      ),
    ).toEqual([
      'gpu-driven.view-selection',
      'standard-scene-surface-data',
      'transmission-backdrop-copy',
      'transmission-backdrop-mip',
      'transmission-forward',
      'single-layer-medium-raw-depth-producer',
      'single-layer-medium-nearest-depth-sampled-producer',
      'single-layer-medium-color',
      'ssr-trace',
      'ssr-compose',
      'smaa-area-upload',
      'smaa-search-upload',
      'smaa-edges',
      'deferred-display-draws',
      'main',
    ]);
    expect(collectExecutedCompatPassNames(['__compat-capture.only'], { gpuDriven: true })).toEqual(
      [],
    );
  });

  it('handles direct-camera transition cleanup and frozen leaf visibility in inspectCameraViews', () => {
    const destroyed: number[] = [];
    let nextTex = 1;
    const registry = new KernelCompatTargetRegistry(
      { setRenderTargetTextureResolver() {} } as never,
      {
        setRenderTargetTextureResolver: () => {},
        createOwnedTexture: () => ok(nextTex++),
        destroyOwnedTexture: (id: number) => destroyed.push(id),
        registerExternalTexture: () => {},
        unregisterExternalTexture: () => {},
        getDefaultAntialias: () => 0,
      } as never,
    );
    const world = new World();
    const cam = world
      .spawn(
        { component: Camera, data: { target: 0 } },
        {
          component: CameraView,
          data: { enabled: true, resolutionScale: 0.5, viewport: [0, 0, 1, 1] },
        },
      )
      .unwrap();
    const scaled = registry.prepareDisplayViews(world, 640, 360, 'rgba8unorm', 1).unwrap();
    expect(scaled.views).toHaveLength(1);
    world.set(cam, CameraView, { resolutionScale: 1 }).unwrap();
    const direct = registry.prepareDisplayViews(world, 640, 360, 'rgba8unorm', 2).unwrap();
    expect(direct.directCamera).toBe(cam);
    expect(direct.views).toEqual([]);
    expect(destroyed).toHaveLength(1);

    world.spawn({ component: Visibility, data: { state: VisibilityStateValue.hidden } }).unwrap();
    const [viewZero] = registry.inspectCameraViews(world, 640, 360, 1, ['main'], 0);
    const [viewOne] = registry.inspectCameraViews(world, 640, 360, 1, ['main'], 1);
    expect(viewZero?.visibility).toEqual({ explicitlyHidden: 0 });
    expect(viewOne?.visibility).toEqual({ explicitlyHidden: 1 });
    expect(viewZero?.viewport).toEqual([0, 0, 1, 1]);
    expect(Object.isFrozen(viewZero?.bloom)).toBe(true);
    expect(Object.isFrozen(viewZero?.ssr)).toBe(true);
    expect(viewZero?.bloom).not.toBe(viewOne?.bloom);
    expect(viewZero?.ssr).not.toBe(viewOne?.ssr);
    expect(viewZero?.bloom).toEqual({ enabled: false, levels: 0, passes: [] });
    expect(viewZero?.ssr).toEqual({ enabled: false, active: false, status: 'off' });
    registry.dispose();
  });

  it('reads material revisions without Result wrapping and preserves custom registry fallback', () => {
    const tracker = createKernelFrameRetentionTracker();
    const assets = new AssetRegistry();
    const matA = assets
      .create({
        kind: 'material',
        passes: [{ name: 'Forward', program: { module: 'forgeax::default-unlit' } }],
      })
      .unwrap();
    const makeHost = (handles: readonly number[]) => ({
      stats: () => ({ graphCompilations: 1, shadowCacheHits: 2 }),
      ecsSource: {
        materialUse: {
          materialCount: handles.length,
          materials: () => handles[Symbol.iterator](),
        },
      },
    });
    const revSpy = vi.spyOn(assets, 'revision');
    tracker.beforeDraw(makeHost([matA]) as never);
    tracker.afterDraw(makeHost([matA]) as never, undefined, assets);
    expect(tracker.snapshot().dirtyMaterials).toBe(1);
    tracker.afterDraw(makeHost([matA]) as never, undefined, assets);
    expect(tracker.snapshot().preparedAssemblyHits).toBe(1);
    expect(tracker.snapshot().dirtyMaterials).toBe(0);
    expect(revSpy).not.toHaveBeenCalled();

    const customRegistry = { revision: vi.fn(() => ok(9)) };
    tracker.afterDraw(makeHost([matA]) as never, undefined, customRegistry as never);
    expect(customRegistry.revision).toHaveBeenCalledWith(matA);
    expect(tracker.snapshot().dirtyMaterials).toBe(1);
    assets.dispose();
  });

  it('invokes optional trackDisplaySubmission onSettled callback once on drain or abort', () => {
    vi.useFakeTimers();
    const settledDrain = vi.fn();
    const t1 = trackDisplaySubmission(
      { finish: () => ok({ frameId: 1 } as FrameSubmitReceipt) },
      undefined,
      settledDrain,
    );
    expect(t1.drain()?.ok).toBe(true);
    t1.abort(new Error('late') as never);
    expect(settledDrain).toHaveBeenCalledTimes(1);

    const settledAbort = vi.fn();
    const t2 = trackDisplaySubmission({ finish: () => undefined }, undefined, settledAbort);
    t2.abort(new Error('lost') as never);
    expect(t2.drain()?.ok).toBe(false);
    expect(settledAbort).toHaveBeenCalledTimes(1);
  });
});
