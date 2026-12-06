import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_FXAA,
  BLOOM_ENABLED,
  Camera,
  DirectionalLight,
  type FrameReceipt,
  LightFunction,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  RectAreaLight,
  type Renderer,
  type RenderWorldLease,
  readLightFunctionAtlasSettings,
  SpotLight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine-render';
import { encodeRenderPublication, type RenderPublication } from '@forgeax/engine-render/internal';
import { EngineEnvironmentError } from '@forgeax/engine-runtime';
import { err, ok } from '@forgeax/engine-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RenderClosedLevelRows } from '../execution/render-closed-level-rows';
import { RenderLevelDeviceWork } from '../execution/render-level-device-work';
import { SourceClosedLevelRows } from '../execution/source-closed-level-rows';
import { createKernelPublishedRendererAdapter } from '../execution/worker-published-kernel-bridge';
import { constructWorkerRendererHost } from '../execution/worker-renderer-host';
import { createLocalLevelOwner } from '../levels/local-app-levels';
import { closedLevelWorld } from './fixtures/closed-level-world';

const hostMocks = vi.hoisted(() => ({
  createKernelCompatRenderer: vi.fn(),
}));

vi.mock('@forgeax/engine-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@forgeax/engine-runtime')>()),
  createKernelCompatRenderer: hostMocks.createKernelCompatRenderer,
}));

function makeBasePublicationPacket(overrides: Partial<RenderPublication> = {}): RenderPublication {
  const box = createPrimitiveMesh('cube').unwrap();
  const identityMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1]);
  return {
    source: 'worker-test',
    epoch: 1,
    revision: 1,
    base: 0,
    baseline: true,
    time: {
      delta: 1 / 60,
      elapsed: 1 / 60,
      maxDeltaSeconds: 0.1,
      unscaledDelta: 1 / 60,
      unscaledElapsed: 1 / 60,
      scale: 1,
    },
    sampleTimeSeconds: 1 / 60,
    temporalReset: false,
    transparentSort: { mode: 0, yzAlpha: 0 } as never,
    metadata: {
      cameras: [
        {
          position: [0, 0, 10],
          world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 10, 1]),
          fov: Math.PI / 3,
          aspect: 16 / 9,
          near: 0.1,
          far: 100,
          projection: 'perspective',
          orthoLeft: -1,
          orthoRight: 1,
          orthoBottom: -1,
          orthoTop: 1,
          tonemap: 0,
          exposure: 1,
          whitePoint: 1,
          antialias: 0,
          bloom: 0,
          bloomThreshold: 1,
          bloomIntensity: 0,
          bloomSmoothWidth: 0.5,
          bloomRadius: 0.5,
          clearColor: [0, 0, 0, 1],
        } as never,
      ],
      auxiliaryCameras: [],
      cubeCameras: [],
      lights: {
        directional: {
          kind: 'directional',
          direction: [0, -1, 0],
          color: [1, 1, 1],
          intensity: 2,
        } as never,
        directionalCount: 1,
        point: [
          {
            kind: 'point',
            position: [1, 2, 3],
            color: [1, 0.8, 0.6],
            intensity: 4,
            invRangeSquared: 0.01,
          } as never,
        ],
        spot: [
          {
            kind: 'spot',
            position: [0, 4, 0],
            direction: [0, -1, 0],
            color: [0.5, 0.8, 1],
            intensity: 3,
            invRangeSquared: 0.04,
            cosInner: 0.9,
            cosOuter: 0.7,
            castShadow: false,
            lightViewProj: undefined,
            shadowAtlasTile: -1,
            mapSize: 0,
            nearPlane: 0.1,
            farPlane: 10,
          } as never,
        ],
        rect: [],
        depthBias: undefined,
        normalBias: undefined,
        directionalShadowError: undefined,
        pointShadow: [],
        directionalCsmConfig: undefined,
        directionalCsmDirection: undefined,
      },
      environment: undefined,
      environmentReady: true,
      skylight: undefined,
      skylightCount: 0,
      skybox: undefined,
      skyboxCount: 0,
      fog: undefined,
      frustumStats: { culled: 0, total: 1 },
      visibilityStats: { explicitlyHidden: 0 },
      postProcessParams: new Map(),
    },
    materials: [
      {
        id: 1,
        value: {
          type: 'standard',
          baseColor: [0.8, 0.2, 0.1, 1],
          metallic: 0.1,
          roughness: 0.4,
          emissive: [0, 0, 0],
        } as never,
      },
    ],
    retiredMaterials: [],
    templates: [
      {
        snapshot: {
          assetHandle: 10,
          material: 1,
          materials: [1],
          materialBindingSources: [],
        } as never,
        dispatch: [],
      },
    ],
    videoFrames: [],
    targets: [],
    targetSources: [],
    features: [],
    programs: [],
    upserts: new Uint32Array([42, 0]),
    removed: new Uint32Array(0),
    retiredJoints: new Uint32Array(0),
    transformEntities: new Uint32Array([42]),
    transforms: identityMat,
    assets: [{ handle: 10, revision: 1, value: box as never }],
    assetPatches: [],
    retiredAssets: [],
    ...overrides,
  };
}

describe('worker-renderer-host construction', () => {
  beforeEach(() => {
    hostMocks.createKernelCompatRenderer.mockReset();
  });

  it('constructs createKernelCompatRenderer unconditionally and propagates environment errors', async () => {
    const canvas = { width: 320, height: 180 } as unknown as OffscreenCanvas;
    const fakeKernel = {
      renderer: { state: () => 'alive' },
      assets: {},
      featureHost: {},
      debugDrawHost: {},
      initialization: Promise.resolve(ok(undefined)),
      host: { tag: 'kernel-host' },
    };
    const timing = { enabled: true } as never;
    const profiler = { beginFrame: vi.fn() } as never;
    const rhiInstrumentation = { beforeSubmit: vi.fn() } as never;
    hostMocks.createKernelCompatRenderer.mockResolvedValueOnce(ok(fakeKernel));
    const kernelResult = await constructWorkerRendererHost({
      canvas,
      rendererOptions: {
        renderBackend: 'auto',
        rhiInstrumentation,
        gpuPassTiming: timing,
        profiler,
      },
      bundler: undefined,
    });
    expect(kernelResult.architecture).toBe('kernel');
    expect(kernelResult.renderer).toBe(fakeKernel.renderer);
    expect(kernelResult.gpuDevice).toBeUndefined();
    expect(hostMocks.createKernelCompatRenderer).toHaveBeenCalledTimes(1);
    expect(hostMocks.createKernelCompatRenderer.mock.calls[0]?.[1]).toMatchObject({
      width: 320,
      height: 180,
      renderBackend: 'auto',
      rhiInstrumentation,
      gpuPassTiming: timing,
      profiler,
      pickViewportHit: expect.any(Function),
    });

    const envErr = new EngineEnvironmentError('no webgpu adapter');
    hostMocks.createKernelCompatRenderer.mockResolvedValueOnce(err(envErr));
    await expect(
      constructWorkerRendererHost({
        canvas,
        rendererOptions: { renderBackend: 'auto' },
        bundler: undefined,
      }),
    ).rejects.toBe(envErr);

    const rhiWrapperOnly = { createBuffer: vi.fn() };
    hostMocks.createKernelCompatRenderer.mockResolvedValueOnce(
      ok({ ...fakeKernel, device: rhiWrapperOnly }),
    );
    const wrappedResult = await constructWorkerRendererHost({
      canvas,
      rendererOptions: { renderBackend: 'webgpu' },
      bundler: undefined,
    });
    expect(wrappedResult.gpuDevice).toBeUndefined();

    const nativeDevice = {
      createBuffer: vi.fn(),
      createShaderModule: vi.fn(),
      createRenderPipelineAsync: vi.fn(),
      createCommandEncoder: vi.fn(),
    };
    hostMocks.createKernelCompatRenderer.mockResolvedValueOnce(
      ok({ ...fakeKernel, device: { createBuffer: vi.fn(), nativeDevice } }),
    );
    const nativeResult = await constructWorkerRendererHost({
      canvas,
      rendererOptions: { renderBackend: 'webgpu' },
      bundler: undefined,
    });
    expect(nativeResult.gpuDevice).toBe(nativeDevice);
  });
});

describe('createKernelPublishedRendererAdapter', () => {
  it('decodes publications into a mirror World, computes bounds, supports scheduled draws, residency and closed levels', async () => {
    const assets = new AssetRegistry();
    let attachedWorld: World | undefined;
    let nextFrameId = 0;
    const drawSpy = vi.fn(() => {
      nextFrameId += 1;
      return ok({
        frameId: nextFrameId,
        deviceGeneration: 3,
        presentation: 'ready',
        completed: Promise.resolve(ok(undefined)),
      } as unknown as FrameReceipt);
    });
    const disposeSpy = vi.fn(async () => ok(undefined));
    const baseRenderer = {
      state: () => 'alive' as const,
      currentDeviceGeneration: () => 3,
      attach: vi.fn((world: World) => {
        attachedWorld = world;
        return ok({ dispose: vi.fn() } as unknown as RenderWorldLease);
      }),
      draw: drawSpy,
      inspect: vi.fn(() => ({
        state: 'alive',
        frame: { frameId: nextFrameId, deviceGeneration: 3 },
        capabilities: { backendKind: 'webgpu', storageBuffer: true },
        limits: { maxTextureDimension2D: 8192 },
      })),
      dispose: disposeSpy,
    } as unknown as Renderer;

    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer, levelHost } = createKernelPublishedRendererAdapter({
      baseRenderer,
      assets,
      identity,
      dynamicGeometryMeshBudgetBytes: 1024 * 1024,
    });

    // Inspection normalizes capabilities.compute.
    expect(renderer.inspect().capabilities.compute).toBe(true);

    // Prepare mesh residency and check budget enforcement.
    const overBudget = renderer.reservePublishedMeshTransfer(2 * 1024 * 1024);
    expect(overBudget.ok).toBe(false);
    const reservation = renderer.reservePublishedMeshTransfer(4096).unwrap();
    const box = createPrimitiveMesh('cube').unwrap();
    const preparedRes = await renderer.preparePublishedMeshResidency(
      {
        source: identity.source,
        epoch: identity.epoch,
        meshHandle: 10 as never,
        revision: 1,
        mesh: box,
      },
      'received',
      { reservation },
    );
    expect(preparedRes.ok).toBe(true);
    reservation.release();

    // Draw baseline encoded publication.
    const packet = makeBasePublicationPacket();
    const wire = encodeRenderPublication(packet, undefined);
    const accepted = vi.fn();
    const receipt = renderer
      .draw({ publication: wire, displayFrameId: 1, onPublicationAccepted: accepted })
      .unwrap();
    expect(accepted).toHaveBeenCalledWith({ source: 'worker-test', epoch: 1, revision: 1 });
    expect(drawSpy).toHaveBeenCalledTimes(1);
    expect(attachedWorld).toBeDefined();
    const countQuery = (world: World, read: readonly unknown[]) => {
      let n = 0;
      world
        .query({ read: read as never })
        .unwrap()
        .forEach(() => {
          n += 1;
        });
      return n;
    };
    if (attachedWorld !== undefined) {
      expect(countQuery(attachedWorld, [Camera])).toBe(1);
      expect(countQuery(attachedWorld, [DirectionalLight])).toBe(1);
      expect(countQuery(attachedWorld, [PointLight])).toBe(1);
      expect(countQuery(attachedWorld, [SpotLight])).toBe(1);
      expect(countQuery(attachedWorld, [MeshFilter, MeshRenderer])).toBe(1);
    }

    // World AABB reflects the [5, 0, 0] translation on the unit cube ([-0.5..0.5] -> [4.5..5.5]).
    const bounds = renderer.bounds(identity, 42);
    expect(bounds).toEqual({ min: [4.5, -0.5, -0.5], max: [5.5, 0.5, 0.5] });

    // Mesh residency consumption reports 'cpu' once for the drawn entity/receipt.
    if (preparedRes.ok) {
      expect(preparedRes.value.consumeRecordStage(receipt, 42)).toBe('cpu');
      expect(preparedRes.value.consumeRecordStage(receipt, 42)).toBeUndefined();
      preparedRes.value.release(true);
    }

    // Cooperative drawScheduled yields through checkpoint and draws delta revision 2.
    const deltaPacket = makeBasePublicationPacket({
      revision: 2,
      base: 1,
      baseline: false,
      upserts: new Uint32Array(0),
      transformEntities: new Uint32Array(0),
      transforms: new Float32Array(0),
      assets: [],
      materials: [],
      templates: [],
    });
    const deltaWire = encodeRenderPublication(deltaPacket, packet.metadata);
    const checkpoint = vi.fn(async () => {});
    const scheduled = await renderer.drawScheduled?.(
      { publication: deltaWire, displayFrameId: 2 },
      { checkpoint, isCurrent: () => true },
    );
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(scheduled?.ok).toBe(true);

    // Closed-level row sync + device work run end-to-end through SourceClosedLevelRows -> levelHost.
    const levelFixture = closedLevelWorld();
    const closedRows = new RenderClosedLevelRows(
      identity,
      levelFixture.world.identity,
      (asset) => {
        const res = levelHost.retainAsset(identity, asset);
        return res.ok ? res.value : undefined;
      },
      (programs) => levelHost.installPrograms(programs),
    );
    const deviceWork = new RenderLevelDeviceWork(
      closedRows,
      (receipt) => sourceRows.receive(receipt),
      () => {},
      levelHost.prepareLevel,
    );
    const sourceRows = new SourceClosedLevelRows(() => ({
      publication: identity,
      worldIdentity: levelFixture.world.identity,
      isCurrent: () => true,
      post(message) {
        if (deviceWork.receive(message)) {
          while (deviceWork.hasWork()) deviceWork.step();
          return;
        }
        sourceRows.receive(closedRows.receive(message));
      },
    }));
    const stagedLevel = (
      await sourceRows.stage(
        { instance: 1, generation: 1, request: 1, attempt: 1 },
        levelFixture.rows,
        { assets: levelFixture.coldAssets },
      )
    ).unwrap();
    expect(
      deviceWork.receive({
        kind: 'closed-level-rows',
        id: stagedLevel.id,
        serial: 999,
        operation: { kind: 'prepare' },
      }),
    ).toBe(true);
    while (deviceWork.hasWork()) deviceWork.step();
    const undo = deviceWork.select({ id: stagedLevel.id, active: true }).unwrap();
    undo();
    sourceRows.invalidate();
    await deviceWork.dispose();
    closedRows.dispose();
    levelFixture.assets.dispose();

    await renderer.dispose();
    expect(disposeSpy).toHaveBeenCalledOnce();
    assets.dispose();
  });

  it('re-uploads replaced mesh revisions in place and indexes delta packet templates per-packet', async () => {
    const assets = new AssetRegistry();
    let attachedWorld: World | undefined;
    let nextFrameId = 0;
    const baseRenderer = {
      state: () => 'alive' as const,
      currentDeviceGeneration: () => 5,
      attach: vi.fn((world: World) => {
        attachedWorld = world;
        return ok({ dispose: vi.fn() } as unknown as RenderWorldLease);
      }),
      draw: vi.fn(() => {
        nextFrameId += 1;
        return ok({
          frameId: nextFrameId,
          deviceGeneration: 5,
          presentation: 'ready',
          completed: Promise.resolve(ok(undefined)),
        } as unknown as FrameReceipt);
      }),
      inspect: vi.fn(() => ({
        renderArchitecture: 'kernel',
        frame: { frameId: nextFrameId, deviceGeneration: 5, width: 64, height: 64 },
        capabilities: { backendKind: 'webgpu', storageBuffer: true },
      })),
      dispose: vi.fn(async () => ok(undefined)),
    } as unknown as Renderer;

    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({ baseRenderer, assets, identity });

    // Frame 1: baseline entity 42 uses narrow box mesh handle 10.
    const narrowBox = createBoxGeometry(1, 1, 1).unwrap();
    const baseline = makeBasePublicationPacket({
      revision: 1,
      assets: [{ handle: 10, revision: 1, value: narrowBox as never }],
    });
    const baselineDraw = renderer.draw({
      publication: encodeRenderPublication(baseline),
      displayFrameId: 10,
    });
    expect(baselineDraw.ok).toBe(true);
    const beforeBounds = renderer.bounds?.(identity, 42);
    expect(beforeBounds?.max[0]).toBeCloseTo(5.5, 2);

    // Frame 2 (Bug 1): replace mesh handle 10 with wide box (width 4) without re-upserting entity 42.
    const wideBox = createBoxGeometry(4, 1, 1).unwrap();
    const reloadDelta = makeBasePublicationPacket({
      revision: 2,
      base: 1,
      baseline: false,
      upserts: new Uint32Array(0),
      transformEntities: new Uint32Array(0),
      transforms: new Float32Array(0),
      assets: [{ handle: 10, revision: 2, value: wideBox as never }],
      materials: [],
      templates: [],
    });
    const reloadDraw = renderer.draw({
      publication: encodeRenderPublication(reloadDelta, baseline.metadata),
      displayFrameId: 11,
    });
    expect(reloadDraw.ok).toBe(true);
    const afterReloadBounds = renderer.bounds?.(identity, 42);
    expect(afterReloadBounds?.max[0]).toBeCloseTo(7, 2);
    const meshRows = [...(attachedWorld?.query({ read: [MeshFilter] }).unwrap() ?? [])];
    expect(meshRows).toHaveLength(1);
    const localHandle = meshRows[0]?.get(MeshFilter).assetHandle;
    expect(localHandle).toBeDefined();
    if (localHandle !== undefined) {
      expect(assets.revision(localHandle).unwrap()).toBeGreaterThan(1);
    }

    // Frame 3 (Bug 3): prepare replacement mesh handle 20 and adopt via delta packet template[0].
    const replacementBox = createBoxGeometry(6, 1, 1).unwrap();
    const prepareMesh = renderer.preparePublishedMeshResidency;
    expect(prepareMesh).toBeDefined();
    if (prepareMesh === undefined) return;
    const prepLease = (
      await prepareMesh(
        {
          ...identity,
          meshHandle: 20 as never,
          revision: 1,
          mesh: replacementBox,
        },
        'received',
      )
    ).unwrap();
    const adoptDelta = makeBasePublicationPacket({
      revision: 3,
      base: 2,
      baseline: false,
      upserts: new Uint32Array([42, 0]),
      transformEntities: new Uint32Array(0),
      transforms: new Float32Array(0),
      assets: [],
      preparedAssets: [{ handle: 20, revision: 1 }],
      materials: [],
      templates: [
        {
          snapshot: {
            assetHandle: 20,
            materials: [1],
            authorVisible: true,
          },
          dispatch: [],
        } as unknown as RenderPublication['templates'][number],
      ],
    });
    const adoptDraw = renderer.draw({
      publication: encodeRenderPublication(adoptDelta, baseline.metadata),
      displayFrameId: 12,
    });
    expect(adoptDraw.ok).toBe(true);
    if (adoptDraw.ok) {
      expect(prepLease.consumeRecordStage(adoptDraw.value, 42)).toBe('cpu');
    }
    expect(renderer.bounds?.(identity, 42)?.max[0]).toBeCloseTo(8, 2);
    prepLease.release(true);

    // Frame 4: Float32Array baseColor + default-unlit shader snapshot preserves unlit blue in place.
    const unlitDelta = makeBasePublicationPacket({
      revision: 4,
      base: 3,
      baseline: false,
      upserts: new Uint32Array(0),
      transformEntities: new Uint32Array(0),
      transforms: new Float32Array(0),
      assets: [],
      materials: [
        {
          id: 1,
          value: {
            baseColor: new Float32Array([0, 0, 1]),
            materialShaderId: 'forgeax::default-unlit',
            metallic: 0,
            roughness: 1,
            passes: [],
          } as never,
        },
      ],
      templates: [],
    });
    const unlitDraw = renderer.draw({
      publication: encodeRenderPublication(unlitDelta, baseline.metadata),
      displayFrameId: 13,
    });
    expect(unlitDraw.ok).toBe(true);
    const mrRows = [...(attachedWorld?.query({ read: [MeshRenderer] }).unwrap() ?? [])];
    const matHandle = mrRows[0]?.get(MeshRenderer).materials[0];
    expect(matHandle).toBeDefined();
    if (matHandle !== undefined) {
      const matAsset = assets.read(matHandle as never).unwrap() as {
        readonly values?: { readonly baseColor?: readonly number[] };
        readonly passes?: readonly { readonly program?: { readonly module?: string } }[];
      };
      expect(matAsset.values?.baseColor).toEqual([0, 0, 1, 1]);
      expect(matAsset.passes?.[0]?.program?.module).toBe('forgeax_material::unlit');
    }

    await renderer.dispose();
    assets.dispose();
  });

  it('evaluates published RenderFeature rows and forwards onFeatureSourceSubmitted + onFeatureSourceCompleted', async () => {
    const assets = new AssetRegistry();
    const baseRenderer = {
      state: () => 'alive' as const,
      currentDeviceGeneration: () => 2,
      attach: vi.fn((world: World) => ok({ world, dispose() {} })),
      draw: vi.fn(() =>
        ok({
          frameId: 7,
          deviceGeneration: 2,
          graphGeneration: 3,
          presentation: 'ready',
          completed: Promise.resolve(ok(undefined)),
        } as unknown as FrameReceipt),
      ),
      inspect: vi.fn(() => ({
        renderArchitecture: 'kernel',
        frame: { frameId: 7, deviceGeneration: 2, width: 64, height: 64 },
        capabilities: { backendKind: 'webgpu', storageBuffer: true },
      })),
      dispose: vi.fn(async () => ok(undefined)),
    } as unknown as Renderer;

    const identity = { source: 'feature-feedback-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer,
      assets,
      identity,
      features: [
        {
          identity: 'worker-policy-counter',
          extract: () => ok(0),
          plan: (value: unknown) =>
            ok({ work: [{ scope: 'frame', resources: [], passes: [] }], sourceFeedback: value }),
        } as never,
      ],
    });

    const submitted: Array<{ readonly identity: string; readonly feedback: unknown }> = [];
    const completions: Array<{
      readonly frameId: number;
      readonly deviceGeneration: number;
      readonly graphGeneration?: number;
    }> = [];
    const packet = makeBasePublicationPacket({
      source: identity.source,
      epoch: identity.epoch,
      revision: 1,
      features: [{ identity: 'worker-policy-counter', data: 42 }],
    });
    const drawn = renderer.draw({
      publication: encodeRenderPublication(packet),
      displayFrameId: 7,
      onFeatureSourceSubmitted: (featureId, feedback) =>
        submitted.push({ identity: featureId, feedback }),
      onFeatureSourceCompleted: (completion) => completions.push(completion),
    });
    expect(drawn.ok).toBe(true);
    expect(submitted).toEqual([{ identity: 'worker-policy-counter', feedback: 42 }]);
    expect(completions).toEqual([{ frameId: 7, deviceGeneration: 2, graphGeneration: 3 }]);

    await renderer.dispose();
    assets.dispose();
  });

  it('sanitizes foreign materialSlots.defaultMaterial and lods handles when mirroring published meshes', async () => {
    const assets = new AssetRegistry();
    let attachedWorld: World | undefined;
    const baseRenderer = {
      state: () => 'alive' as const,
      currentDeviceGeneration: () => 1,
      attach: vi.fn((world: World) => {
        attachedWorld = world;
        return ok({ world, dispose() {} } as unknown as RenderWorldLease);
      }),
      draw: vi.fn(() =>
        ok({
          frameId: 1,
          deviceGeneration: 1,
          presentation: 'ready',
          completed: Promise.resolve(ok(undefined)),
        } as unknown as FrameReceipt),
      ),
      inspect: vi.fn(() => ({
        renderArchitecture: 'kernel',
        frame: { frameId: 1, deviceGeneration: 1, width: 64, height: 64 },
        capabilities: { backendKind: 'webgpu', storageBuffer: true },
      })),
      dispose: vi.fn(async () => ok(undefined)),
    } as unknown as Renderer;

    const identity = { source: 'foreign-slot-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer,
      assets,
      identity,
    });

    const box = createPrimitiveMesh('cube').unwrap();
    const foreignMesh = {
      ...box,
      materialSlots: [
        { slotName: 'surface', sourceKey: 'proof:box', defaultMaterial: 999_999 as never },
      ],
      lods: [{ mesh: 888_888 as never, screenCoverage: 0.25 }],
    };
    const packet = makeBasePublicationPacket({
      source: identity.source,
      epoch: identity.epoch,
      revision: 1,
      assets: [{ handle: 42, revision: 1, value: foreignMesh as never }],
      materials: [
        {
          id: 7,
          value: {
            materialHandle: 999_999,
            materialShaderId: 'forgeax_material::unlit',
            baseColor: [0.9, 0.25, 0.08],
          } as never,
        },
      ],
      templates: [
        {
          key: 'foreign-slot-box',
          snapshot: {
            assetHandle: 42,
            material: 7,
            materials: [7],
            authorVisible: true,
          } as never,
        },
      ],
      upserts: new Uint32Array([501, 0]),
      transformEntities: new Uint32Array([501]),
      transforms: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    });

    const drawn = renderer.draw({
      publication: encodeRenderPublication(packet),
      displayFrameId: 1,
    });
    expect(drawn.ok).toBe(true);
    const rows = [...(attachedWorld?.query({ read: [MeshFilter, MeshRenderer] }).unwrap() ?? [])];
    expect(rows).toHaveLength(1);
    const matHandle = rows[0]?.get(MeshRenderer).materials[0];
    expect(matHandle).toBeDefined();
    if (matHandle !== undefined) {
      const matAsset = assets.read(matHandle as never).unwrap() as {
        readonly values?: { readonly baseColor?: readonly number[] };
        readonly passes?: readonly { readonly program?: { readonly module?: string } }[];
      };
      expect(matAsset.values?.baseColor).toEqual([0.9, 0.25, 0.08, 1]);
      expect(matAsset.passes?.[0]?.program?.module).toBe('forgeax_material::unlit');
    }
    const bounds = renderer.bounds(identity, 501 as never);
    expect(bounds).toBeDefined();
    expect(bounds?.min[0]).toBeLessThan(bounds?.max[0] ?? 0);

    await renderer.dispose();
    assets.dispose();
  });

  it('maps string camera tonemap/antialias/bloom codes and guards unmapped emissiveTexture', async () => {
    const assets = new AssetRegistry();
    let attachedWorld: World | undefined;
    const baseRenderer = {
      state: () => 'alive' as const,
      currentDeviceGeneration: () => 1,
      attach: vi.fn((world: World) => {
        attachedWorld = world;
        return ok({ world, dispose() {} } as unknown as RenderWorldLease);
      }),
      draw: vi.fn(() =>
        ok({
          frameId: 1,
          deviceGeneration: 1,
          presentation: 'ready',
          completed: Promise.resolve(ok(undefined)),
        } as unknown as FrameReceipt),
      ),
      inspect: vi.fn(() => ({
        renderArchitecture: 'kernel',
        frame: { frameId: 1, deviceGeneration: 1, width: 64, height: 64 },
        capabilities: { backendKind: 'webgpu', storageBuffer: true },
      })),
      dispose: vi.fn(async () => ok(undefined)),
    } as unknown as Renderer;

    const identity = { source: 'camera-tonemap-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer,
      assets,
      identity,
    });

    const box = createPrimitiveMesh('cube').unwrap();
    const basePacket = makeBasePublicationPacket({
      source: identity.source,
      epoch: identity.epoch,
      revision: 1,
      assets: [{ handle: 43, revision: 1, value: box as never }],
      materials: [
        {
          id: 8,
          value: {
            materialHandle: 88,
            baseColor: [1, 1, 1],
            emissive: [2, 2, 2],
            emissiveTexture: 777,
          } as never,
        },
      ],
      templates: [
        {
          key: 'emissive-masked-box',
          snapshot: {
            assetHandle: 43,
            material: 8,
            materials: [8],
            authorVisible: true,
          } as never,
        },
      ],
      upserts: new Uint32Array([601, 0]),
      transformEntities: new Uint32Array([601]),
      transforms: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    });
    const packet = {
      ...basePacket,
      metadata: {
        ...basePacket.metadata,
        cameras: [
          {
            ...basePacket.metadata.cameras[0],
            tonemap: 'aces-filmic',
            antialias: 'fxaa',
            bloom: 'on',
          },
        ],
      },
    } as unknown as RenderPublication;

    expect(
      renderer.draw({
        publication: encodeRenderPublication(packet),
        displayFrameId: 1,
      }).ok,
    ).toBe(true);

    const camRows = [...(attachedWorld?.query({ read: [Camera] }).unwrap() ?? [])];
    expect(camRows).toHaveLength(1);
    expect(camRows[0]?.get(Camera).tonemap).toBe(TONEMAP_ACES_FILMIC);
    expect(camRows[0]?.get(Camera).antialias).toBe(ANTIALIAS_FXAA);
    expect(camRows[0]?.get(Camera).bloom).toBe(BLOOM_ENABLED);

    const meshRows = [...(attachedWorld?.query({ read: [MeshRenderer] }).unwrap() ?? [])];
    const matHandle = meshRows[0]?.get(MeshRenderer).materials[0];
    expect(matHandle).toBeDefined();
    if (matHandle !== undefined) {
      const matAsset = assets.read(matHandle as never).unwrap() as {
        readonly values?: { readonly emissive?: readonly number[] };
      };
      expect(matAsset.values?.emissive).toEqual([0, 0, 0]);
    }

    await renderer.dispose();
    assets.dispose();
  });

  it('mirrors LightFunction, RectAreaLight, Atlas settings, and GpuTextureAsset GUIDs onto mirror World', async () => {
    const assets = new AssetRegistry();
    let attachedWorld: World | undefined;
    const baseRenderer = {
      state: () => 'alive' as const,
      currentDeviceGeneration: () => 1,
      attach: vi.fn((w: World) => {
        attachedWorld = w;
        return ok({ world: w, dispose: vi.fn() } as unknown as RenderWorldLease);
      }),
      draw: vi.fn(() =>
        ok({
          frameId: 1,
          deviceGeneration: 1,
          presentation: 'ready',
          completed: Promise.resolve(ok(undefined)),
        } as unknown as FrameReceipt),
      ),
      inspect: vi.fn(() => ({
        renderArchitecture: 'kernel',
        frame: { frameId: 1, deviceGeneration: 1, width: 64, height: 64 },
        capabilities: { backendKind: 'webgpu', storageBuffer: true },
      })),
      dispose: vi.fn(async () => ok(undefined)),
    } as unknown as Renderer;

    const identity = { source: 'lf-worker-bridge-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer,
      assets,
      identity,
    });

    const genGuid = '01950000-0000-7000-8000-000000000f01';
    const texAsset = {
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
      format: 'rgba8unorm',
      colorSpace: 'linear',
      mips: { kind: 'none' },
      data: new Uint8Array([255, 0, 0, 255]),
    };
    const lfMatAsset = Materials.lightFunction({
      module: 'test::lf_worker',
      parameters: [{ name: 'maskTex', type: 'texture' }],
      values: { maskTex: { texture: 51 as never } },
    });
    const basePacket = makeBasePublicationPacket({
      source: identity.source,
      epoch: identity.epoch,
      revision: 1,
      assets: [
        { handle: 51, revision: 1, guid: genGuid, value: texAsset as never },
        { handle: 52, revision: 1, value: lfMatAsset as never },
      ],
    });
    const packet = {
      ...basePacket,
      metadata: {
        ...basePacket.metadata,
        lightFunctionAtlasSettings: {
          enabled: true,
          format: 'rgba16float',
          edgeSize: 4,
          slotResolution: 128,
          debugPreview: false,
          debugPreviewLayout: { rightPx: 16, topPx: 16, sizePx: 160, gridOpacity: 0.35 },
        },
        lights: {
          ...basePacket.metadata.lights,
          rect: [
            {
              position: [0, 1, 2],
              axisX: [1, 0, 0],
              axisY: [0, 1, 0],
              color: [0.5, 1, 0.5],
              intensity: 18,
              halfWidth: 1.5,
              halfHeight: 1.0,
              invRangeSquared: 0.01,
              lightFunction: {
                materialHandle: 52,
                scale: [2, 2, 1],
                fadeDistance: 50,
                disabledBrightness: 0.5,
                uvMode: 'clamp',
                anchor: [0, 0, 0],
                rollDeg: 15,
              },
            },
          ],
        },
      },
    } as unknown as RenderPublication;

    expect(
      renderer.draw({
        publication: encodeRenderPublication(packet),
        displayFrameId: 1,
      }).ok,
    ).toBe(true);

    expect(attachedWorld).toBeDefined();
    if (attachedWorld !== undefined) {
      const settings = readLightFunctionAtlasSettings(attachedWorld);
      expect(settings.format).toBe('rgba16float');
      expect(settings.edgeSize).toBe(4);
      const rectRows = [...attachedWorld.query({ read: [RectAreaLight, LightFunction] }).unwrap()];
      expect(rectRows).toHaveLength(1);
      expect(rectRows[0]?.get(RectAreaLight).width).toBeCloseTo(3.0);
      expect(rectRows[0]?.get(LightFunction).rollDeg).toBeCloseTo(15);
      const findByGuid = (assets as unknown as { findByGuid?: (guid: string) => unknown })
        .findByGuid;
      expect(findByGuid?.(genGuid)).toBeDefined();
    }

    await renderer.dispose();
    assets.dispose();
  });
});

describe('createLocalLevelOwner kernel CandidateRenderHost fallback', () => {
  it('admits a prepared Level candidate when Renderer reports renderArchitecture kernel', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const sceneHandle = assets
      .create({
        kind: 'scene',
        name: 'kernel-level-test',
        entities: [{ components: [] }],
      } as never)
      .unwrap();
    const kernelRenderer = {
      state: () => 'alive' as const,
      inspect: () => ({ renderArchitecture: 'kernel' }),
    } as unknown as Renderer;
    const owner = createLocalLevelOwner(
      world,
      assets,
      kernelRenderer,
      () => 0,
      () => false,
    );
    const created = owner.create(sceneHandle);
    expect(created.ok).toBe(true);
    owner.stopRequests();
    assets.dispose();
  });
});
