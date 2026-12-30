import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createWorldReplicaSource } from '@forgeax/engine-ecs/replica';
import { createBoxGeometry, createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  AmbientOcclusion,
  ANTIALIAS_TEMPORAL_UPSCALER,
  Atmosphere,
  CAMERA_EXPOSURE_MODE_AUTO,
  Camera,
  CameraView,
  CapsuleShadow,
  CubeCamera,
  DepthOfField,
  DirectionalLight,
  type FrameReceipt,
  getActiveCamera,
  LightFunction,
  Materials,
  MeshFilter,
  MeshRenderer,
  PlanarReflection,
  PointLight,
  PointLightShadow,
  PostProcessParams,
  ProjectedDecal,
  RectAreaLight,
  ReflectionProbe,
  type Renderer,
  type RenderTarget,
  type RenderWorldLease,
  readLightFunctionAtlasSettings,
  ScreenSpaceReflection,
  ShadowParticipation,
  SpotLight,
  TRANSPARENCY_WEIGHTED_BLENDED,
  VolumetricFog,
  VolumetricFogSamplingValue,
} from '@forgeax/engine-render';
import { getTransparentSortConfig } from '@forgeax/engine-render/internal';
import { EngineEnvironmentError, type RenderPublication } from '@forgeax/engine-runtime';
import {
  encodeRenderPublication,
  RENDER_WORLD_COMPONENTS,
} from '@forgeax/engine-runtime/internal/publication';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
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
    materials: [],
    retiredMaterials: [],
    templates: [],
    videoFrames: [],
    targets: [],
    targetSources: [],
    features: [],
    programs: [],
    upserts: new Uint32Array(0),
    removed: new Uint32Array(0),
    retiredJoints: new Uint32Array(0),
    transformEntities: new Uint32Array(0),
    transforms: new Float32Array(0),
    assets: [],
    assetPatches: [],
    retiredAssets: [],
    ...overrides,
  };
}

/** A source World with its registry, publishing replica deltas the way the publisher does. */
function createSource(identity = { source: 'worker-test', epoch: 1 }) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const replica = createWorldReplicaSource(world, RENDER_WORLD_COMPONENTS);
  let revision = 0;
  return {
    assets,
    world,
    /** Everything changed since the last publication, carrying the named asset handles. */
    publish(
      handles: readonly number[] = [],
      overrides: Partial<RenderPublication> = {},
    ): RenderPublication {
      const read = replica.read();
      read.accept();
      revision += 1;
      return makeBasePublicationPacket({
        ...identity,
        revision,
        base: revision - 1,
        baseline: revision === 1,
        replica: read.delta,
        assets: handles.map((handle) => ({
          handle,
          revision: 1,
          value: assets.read(handle as never).unwrap() as never,
        })),
        ...overrides,
      });
    },
  };
}

const AT_X5 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1]);

function spawnBox(
  source: ReturnType<typeof createSource>,
  mesh: number,
  material: number,
  world = AT_X5,
) {
  return source.world
    .spawn(
      { component: Transform, data: { pos: [world[12] ?? 0, world[13] ?? 0, world[14] ?? 0] } },
      { component: GlobalTransform, data: { world } },
      { component: MeshFilter, data: { assetHandle: mesh } as never },
      { component: MeshRenderer, data: { materials: [material] } as never },
    )
    .unwrap();
}

function createBaseRenderer(deviceGeneration: number) {
  const state: { attachedWorld: World | undefined; frameId: number } = {
    attachedWorld: undefined,
    frameId: 0,
  };
  const draw = vi.fn(() => {
    state.frameId += 1;
    return ok({
      frameId: state.frameId,
      deviceGeneration,
      graphGeneration: 3,
      presentation: 'ready',
      completed: Promise.resolve(ok(undefined)),
    } as unknown as FrameReceipt);
  });
  const dispose = vi.fn(async () => ok(undefined));
  const renderer = {
    state: () => 'alive' as const,
    currentDeviceGeneration: () => deviceGeneration,
    attach: vi.fn((world: World) => {
      state.attachedWorld = world;
      return ok({ dispose: vi.fn() } as unknown as RenderWorldLease);
    }),
    draw,
    inspect: vi.fn(() => ({
      state: 'alive',
      renderArchitecture: 'kernel',
      frame: { frameId: state.frameId, deviceGeneration, width: 64, height: 64 },
      capabilities: { backendKind: 'webgpu', storageBuffer: true },
      limits: { maxTextureDimension2D: 8192 },
    })),
    dispose,
  } as unknown as Renderer;
  return { renderer, state, draw, dispose };
}

function countRows(world: World, read: readonly unknown[]): number {
  let count = 0;
  world
    .query({ with: read as never })
    .unwrap()
    .forEach(() => {
      count += 1;
    });
  return count;
}

describe('createKernelPublishedRendererAdapter', () => {
  it('applies publications to a replica World, computes bounds, supports scheduled draws, residency and closed levels', async () => {
    const assets = new AssetRegistry();
    const base = createBaseRenderer(3);
    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer, levelHost } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
      dynamicGeometryMeshBudgetBytes: 1024 * 1024,
    });

    // Inspection normalizes capabilities.compute.
    expect(renderer.inspect().capabilities.compute).toBe(true);

    const source = createSource(identity);
    const box = createPrimitiveMesh('cube').unwrap();
    const mesh = source.assets.create(box).unwrap() as number;
    const material = source.assets
      .create(Materials.standard({ baseColor: [0.8, 0.2, 0.1, 1] }))
      .unwrap() as number;
    const entity = spawnBox(source, mesh, material) as number;
    source.world
      .spawn({ component: Transform, data: { pos: [0, 0, 10] } }, { component: Camera, data: {} })
      .unwrap();
    source.world.spawn({ component: DirectionalLight, data: {} }).unwrap();
    source.world.spawn({ component: PointLight, data: {} }).unwrap();
    source.world.spawn({ component: SpotLight, data: {} }).unwrap();

    // Prepare mesh residency and check budget enforcement.
    const overBudget = renderer.reservePublishedMeshTransfer(2 * 1024 * 1024);
    expect(overBudget.ok).toBe(false);
    const reservation = renderer.reservePublishedMeshTransfer(4096).unwrap();
    const preparedRes = await renderer.preparePublishedMeshResidency(
      { ...identity, meshHandle: mesh as never, revision: 1, mesh: box },
      'received',
      { reservation },
    );
    expect(preparedRes.ok).toBe(true);
    reservation.release();

    // Draw the baseline publication.
    const accepted = vi.fn();
    const receipt = renderer
      .draw({
        publication: encodeRenderPublication(source.publish([mesh, material])),
        displayFrameId: 1,
        onPublicationAccepted: accepted,
      })
      .unwrap();
    expect(accepted).toHaveBeenCalledWith({ source: 'worker-test', epoch: 1, revision: 1 });
    expect(base.draw).toHaveBeenCalledTimes(1);
    const replicaWorld = base.state.attachedWorld as World;
    expect(countRows(replicaWorld, [Camera])).toBe(1);
    expect(countRows(replicaWorld, [DirectionalLight])).toBe(1);
    expect(countRows(replicaWorld, [PointLight])).toBe(1);
    expect(countRows(replicaWorld, [SpotLight])).toBe(1);
    expect(countRows(replicaWorld, [MeshFilter, MeshRenderer])).toBe(1);

    // World AABB reflects the [5, 0, 0] translation on the unit cube ([-0.5..0.5] -> [4.5..5.5]).
    expect(renderer.bounds(identity, entity)).toEqual({
      min: [4.5, -0.5, -0.5],
      max: [5.5, 0.5, 0.5],
    });

    // Mesh residency consumption reports 'cpu' once for the drawn entity/receipt.
    if (preparedRes.ok) {
      expect(preparedRes.value.consumeRecordStage(receipt, entity)).toBe('cpu');
      expect(preparedRes.value.consumeRecordStage(receipt, entity)).toBeUndefined();
      preparedRes.value.release(true);
    }

    // A despawn in the source World removes the entity from the replica World.
    const checkpoint = vi.fn(async () => {});
    source.world.despawn(entity as never).unwrap();
    const scheduled = await renderer.drawScheduled?.(
      { publication: encodeRenderPublication(source.publish()), displayFrameId: 2 },
      { checkpoint, isCurrent: () => true },
    );
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(scheduled?.ok).toBe(true);
    expect(countRows(replicaWorld, [MeshFilter, MeshRenderer])).toBe(0);
    expect(renderer.bounds(identity, entity)).toBeUndefined();

    // A publication that skips a revision is rejected.
    const skipped = source.publish();
    expect(
      renderer.draw({
        publication: encodeRenderPublication({ ...skipped, base: skipped.base + 1 }),
        displayFrameId: 3,
      }).ok,
    ).toBe(false);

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
    expect(base.dispose).toHaveBeenCalledOnce();
    source.assets.dispose();
    assets.dispose();
  });

  it('replaces a mesh revision in place, adopts a prepared mesh, and resolves a mesh that arrives late', async () => {
    const assets = new AssetRegistry();
    const base = createBaseRenderer(5);
    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
    });
    const source = createSource(identity);
    const mesh = source.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as number;
    const material = source.assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1] }))
      .unwrap() as number;
    const entity = spawnBox(source, mesh, material) as number;
    const draw = (packet: RenderPublication, displayFrameId: number) =>
      renderer.draw({ publication: encodeRenderPublication(packet), displayFrameId });

    expect(draw(source.publish([mesh, material]), 10).ok).toBe(true);
    expect(renderer.bounds(identity, entity)?.max[0]).toBeCloseTo(5.5, 2);
    const filterRows = () => [
      ...(base.state.attachedWorld?.query({ read: [MeshFilter] }).unwrap() ?? []),
    ];
    const localMesh = filterRows()[0]?.get(MeshFilter).assetHandle;

    // The same source handle with new content replaces this side's mesh in place.
    source.assets.replace(mesh as never, createBoxGeometry(4, 1, 1).unwrap() as never).unwrap();
    expect(draw(source.publish([mesh]), 11).ok).toBe(true);
    expect(filterRows()[0]?.get(MeshFilter).assetHandle).toBe(localMesh);
    expect(renderer.bounds(identity, entity)?.max[0]).toBeCloseTo(7, 2);

    // A mesh prepared ahead of its publication is adopted by handle and revision.
    const wide = createBoxGeometry(6, 1, 1).unwrap();
    const prepared = source.assets.create(wide).unwrap() as number;
    const lease = (
      await renderer.preparePublishedMeshResidency(
        { ...identity, meshHandle: prepared as never, revision: 1, mesh: wide },
        'received',
      )
    ).unwrap();
    source.world.set(entity as never, MeshFilter, { assetHandle: prepared } as never).unwrap();
    const adopted = draw(
      source.publish([], { preparedAssets: [{ handle: prepared, revision: 1 }] }),
      12,
    );
    expect(adopted.ok).toBe(true);
    if (adopted.ok) expect(lease.consumeRecordStage(adopted.value, entity)).toBe('cpu');
    expect(renderer.bounds(identity, entity)?.max[0]).toBeCloseTo(8, 2);
    lease.release(true);

    // A row whose mesh has not arrived draws nothing and is completed when the mesh does.
    const late = source.assets.create(createBoxGeometry(2, 1, 1).unwrap()).unwrap() as number;
    const waiting = spawnBox(source, late, material) as number;
    expect(draw(source.publish(), 13).ok).toBe(true);
    expect(renderer.bounds(identity, waiting)).toBeUndefined();
    expect(draw(source.publish([late]), 14).ok).toBe(true);
    expect(renderer.bounds(identity, waiting)?.max[0]).toBeCloseTo(6, 2);

    await renderer.dispose();
    source.assets.dispose();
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
    const packet = createSource(identity).publish([], {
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

  it('rewrites received asset references by field, never by numeric coincidence', async () => {
    const assets = new AssetRegistry();
    // Shift this side's handles so no source handle equals its local counterpart.
    assets.create(Materials.standard({ baseColor: [0, 0, 0, 1] })).unwrap();
    assets.create(Materials.standard({ baseColor: [0, 0, 0, 1] })).unwrap();
    const base = createBaseRenderer(1);
    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
    });
    const source = createSource(identity);
    const box = createPrimitiveMesh('cube').unwrap();
    // A scalar material value that equals a published handle must stay a scalar.
    const mesh = source.assets.create(box).unwrap() as number;
    const material = source.assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1], metallic: mesh, roughness: mesh }))
      .unwrap() as number;
    spawnBox(source, mesh, material);
    const published = source.publish([material]);
    const packet: RenderPublication = {
      ...published,
      assets: [
        ...published.assets,
        {
          handle: mesh,
          revision: 1,
          value: {
            ...box,
            materialSlots: [
              { slotName: 'held', defaultMaterial: material },
              { slotName: 'foreign', defaultMaterial: 987 },
            ],
            lods: [{ mesh: 988, screenSize: 0.1 }],
          } as never,
        },
      ],
    };
    expect(
      renderer.draw({ publication: encodeRenderPublication(packet), displayFrameId: 1 }).ok,
    ).toBe(true);

    const replicaWorld = base.state.attachedWorld as World;
    const row = [...replicaWorld.query({ read: [MeshFilter, MeshRenderer] }).unwrap()][0];
    const localMaterial = row?.get(MeshRenderer).materials[0] as number;
    const localMesh = row?.get(MeshFilter).assetHandle as number;
    expect(localMaterial).not.toBe(material);
    const receivedMaterial = assets.read(localMaterial as never).unwrap() as {
      readonly values?: { readonly metallic?: number; readonly roughness?: number };
    };
    expect(localMesh).not.toBe(mesh);
    expect(receivedMaterial.values?.metallic).toBe(mesh);
    expect(receivedMaterial.values?.roughness).toBe(mesh);
    const receivedMesh = assets.read(localMesh as never).unwrap() as {
      readonly materialSlots: readonly { slotName: string; defaultMaterial?: number }[];
      readonly lods?: readonly unknown[];
    };
    expect(receivedMesh.materialSlots).toEqual([
      { slotName: 'held', defaultMaterial: localMaterial },
      { slotName: 'foreign' },
    ]);
    expect(receivedMesh.lods).toBeUndefined();

    await renderer.dispose();
    source.assets.dispose();
    assets.dispose();
  });

  it('binds a Level texture that is retained after the material that samples it was registered', async () => {
    const assets = new AssetRegistry();
    assets.create(Materials.standard({ baseColor: [0, 0, 0, 1] })).unwrap();
    const base = createBaseRenderer(1);
    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer, levelHost } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
    });
    const source = createSource(identity);
    const mesh = source.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as number;
    const texture = source.assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array(16),
      } as never)
      .unwrap() as number;
    const material = source.assets
      .create(
        Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture: { texture } } as never),
      )
      .unwrap() as number;
    const held = (handle: number) =>
      levelHost.retainAsset(identity, {
        handle,
        revision: 1,
        value: source.assets.read(handle as never).unwrap(),
      } as never);

    // The material is held and a row names it before the texture's own retention arrives.
    expect(held(material).ok).toBe(true);
    spawnBox(source, mesh, material);
    expect(
      renderer.draw({
        publication: encodeRenderPublication(source.publish([mesh])),
        displayFrameId: 1,
      }).ok,
    ).toBe(true);
    const replicaWorld = base.state.attachedWorld as World;
    const localMaterial = () =>
      [...replicaWorld.query({ read: [MeshRenderer] }).unwrap()][0]?.get(MeshRenderer)
        .materials[0] as number;
    const boundTexture = () =>
      (
        assets.read(localMaterial() as never).unwrap() as {
          readonly values?: { readonly baseColorTexture?: { readonly texture?: number } };
        }
      ).values?.baseColorTexture?.texture;
    expect(localMaterial()).toBeGreaterThan(0);
    expect(boundTexture()).toBeUndefined();

    expect(held(texture).ok).toBe(true);
    expect(
      renderer.draw({ publication: encodeRenderPublication(source.publish()), displayFrameId: 2 })
        .ok,
    ).toBe(true);
    const bound = boundTexture();
    expect(bound).toBeGreaterThan(0);
    expect((assets.read(bound as never).unwrap() as { kind: string }).kind).toBe('texture');

    await renderer.dispose();
    source.assets.dispose();
    assets.dispose();
  });

  it('creates a static-switch material with the program contract its row carries', async () => {
    const assets = new AssetRegistry();
    const base = createBaseRenderer(1);
    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
    });
    const source = createSource(identity);
    const mesh = source.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as number;
    // A custom surface module with static switches selects a cooked program, so the registry
    // refuses the material without the projection that names it. The source registry of this
    // fixture holds no cooked material, so plain materials hold the handles and the rows below
    // stand for cooked ones.
    const value = (red: number) =>
      Materials.standard({
        surfaceModule: 'game::custom_surface_cutover',
        parameters: [{ name: 'baseColor', type: 'vec4', default: [1, 1, 1, 1] }],
        values: { baseColor: [red, 0, 0, 1] },
        staticSwitches: { textures: true },
      }) as never;
    const projection = {
      materialGuid: '019a50a5-0000-7000-8000-000000000725',
      publicationGeneration: 1,
      specializationKey: 'textures',
      artifactHash: 'textures',
      passes: [],
      runtimeValues: {},
      staticSelection: [
        'static-switch:alphaClipping=false',
        'static-switch:alphaHash=false',
        'static-switch:textures=true',
      ],
    };
    const [coated, shared, cleared] = [0, 1, 2].map(
      () =>
        source.assets.create(Materials.standard({ baseColor: [1, 0, 0, 1] })).unwrap() as number,
    ) as [number, number, number];
    spawnBox(source, mesh, coated);
    spawnBox(source, mesh, shared);
    spawnBox(source, mesh, cleared);
    const published = source.publish([mesh]);
    const packet: RenderPublication = {
      ...published,
      assets: [
        ...published.assets,
        { handle: coated, revision: 1, value: value(1), materialProjection: projection },
        // A second material adopts the projection its holder was accepted with.
        { handle: shared, revision: 1, value: value(0.5), materialProjectionSource: coated },
        // Null clears the contract: this side refuses the switch and holds no material.
        { handle: cleared, revision: 1, value: value(0.25), materialProjection: null },
      ],
    };
    expect(
      renderer.draw({ publication: encodeRenderPublication(packet), displayFrameId: 1 }).ok,
    ).toBe(true);

    const replicaWorld = base.state.attachedWorld as World;
    // A query row is a view the iteration reuses, so each handle is read while it is current.
    const materials: number[] = [];
    for (const row of replicaWorld.query({ read: [MeshRenderer] }).unwrap())
      materials.push(row.get(MeshRenderer).materials[0] as number);
    const held = materials.filter((handle) => handle > 0 && assets.read(handle as never).ok);
    expect(held).toHaveLength(2);
    for (const handle of held)
      expect(assets.getMaterialProjection(handle as never).unwrap()?.staticSelection).toEqual(
        projection.staticSelection,
      );
    // The refused row is reported, and leaves the report once a row for it is accepted.
    expect(renderer.inspect({ fields: ['receivedAssets'] }).receivedAssets?.refused).toEqual([
      { sourceHandle: cleared, kind: 'material', code: 'material-specialization-not-cooked' },
    ]);
    const repaired = source.publish([], {
      assets: [
        { handle: cleared, revision: 2, value: value(0.25), materialProjection: projection },
      ],
    });
    expect(
      renderer.draw({ publication: encodeRenderPublication(repaired), displayFrameId: 2 }).ok,
    ).toBe(true);
    expect(renderer.inspect({ fields: ['receivedAssets'] }).receivedAssets?.refused).toEqual([]);

    await renderer.dispose();
    source.assets.dispose();
    assets.dispose();
  });

  it('applies a published material value patch to the held material', async () => {
    const assets = new AssetRegistry();
    const base = createBaseRenderer(1);
    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
    });
    const source = createSource(identity);
    const mesh = source.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as number;
    const material = source.assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1] }))
      .unwrap() as number;
    spawnBox(source, mesh, material);
    const draw = (packet: RenderPublication, displayFrameId: number) =>
      renderer.draw({ publication: encodeRenderPublication(packet), displayFrameId });
    expect(draw(source.publish([mesh, material]), 1).ok).toBe(true);
    const row = [
      ...(base.state.attachedWorld as World).query({ read: [MeshRenderer] }).unwrap(),
    ][0];
    const local = row?.get(MeshRenderer).materials[0] as number;
    const baseColor = () =>
      Array.from(
        (assets.read(local as never).unwrap() as { values: { baseColor: ArrayLike<number> } })
          .values.baseColor,
      );
    expect(baseColor()).toEqual([1, 1, 1, 1]);

    const values = { baseColor: [0.25, 1, 0.25, 1] };
    const patch = {
      handle: material,
      base: 1,
      revision: 2,
      fields: { values },
      removed: [],
      ranges: [],
    };
    expect(draw(source.publish([], { assetPatches: [patch] }), 2).ok).toBe(true);
    expect(baseColor()).toEqual([0.25, 1, 0.25, 1]);

    // A malformed patch rejects the publication.
    const malformed = { ...patch, revision: 3, fields: { passes: [] } };
    expect(draw(source.publish([], { assetPatches: [malformed] }), 3).ok).toBe(false);

    await renderer.dispose();
    source.assets.dispose();
    assets.dispose();
  });

  it('binds a held Level texture that only a material value patch names', async () => {
    const assets = new AssetRegistry();
    assets.create(Materials.standard({ baseColor: [0, 0, 0, 1] })).unwrap();
    const base = createBaseRenderer(1);
    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer, levelHost } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
    });
    const source = createSource(identity);
    const mesh = source.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as number;
    const createTexture = () =>
      source.assets
        .create({
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
          data: new Uint8Array(16),
        } as never)
        .unwrap() as number;
    const first = createTexture();
    const texture = createTexture();
    const material = source.assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: { texture: first },
        } as never),
      )
      .unwrap() as number;
    spawnBox(source, mesh, material);
    const draw = (packet: RenderPublication, displayFrameId: number) =>
      renderer.draw({ publication: encodeRenderPublication(packet), displayFrameId });
    expect(draw(source.publish([mesh, first, material]), 1).ok).toBe(true);
    const row = [
      ...(base.state.attachedWorld as World).query({ read: [MeshRenderer] }).unwrap(),
    ][0];
    const local = row?.get(MeshRenderer).materials[0] as number;

    const boundTexture = () =>
      (
        assets.read(local as never).unwrap() as {
          readonly values?: { readonly baseColorTexture?: { readonly texture?: number } };
        }
      ).values?.baseColorTexture?.texture;
    const boundBefore = boundTexture();
    expect(boundBefore).toBeGreaterThan(0);

    // The Level holds the second texture; no row and no registered material names it yet.
    expect(
      levelHost.retainAsset(identity, {
        handle: texture,
        revision: 1,
        value: source.assets.read(texture as never).unwrap(),
      } as never).ok,
    ).toBe(true);
    const patch = {
      handle: material,
      base: 1,
      revision: 2,
      fields: { values: { baseColor: [1, 1, 1, 1], baseColorTexture: { texture } } },
      removed: [],
      ranges: [],
    };
    expect(draw(source.publish([], { assetPatches: [patch] }), 2).ok).toBe(true);
    const bound = boundTexture();
    expect(bound).toBeGreaterThan(0);
    expect(bound).not.toBe(boundBefore);
    expect((assets.read(bound as never).unwrap() as { kind: string }).kind).toBe('texture');

    await renderer.dispose();
    source.assets.dispose();
    assets.dispose();
  });

  it('keeps a value patch applied while the material waits for its Level texture', async () => {
    const assets = new AssetRegistry();
    assets.create(Materials.standard({ baseColor: [0, 0, 0, 1] })).unwrap();
    const base = createBaseRenderer(1);
    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer, levelHost } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
    });
    const source = createSource(identity);
    const mesh = source.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as number;
    const texture = source.assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array(16),
      } as never)
      .unwrap() as number;
    const material = source.assets
      .create(
        Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture: { texture } } as never),
      )
      .unwrap() as number;
    const held = (handle: number) =>
      levelHost.retainAsset(identity, {
        handle,
        revision: 1,
        value: source.assets.read(handle as never).unwrap(),
      } as never);
    const draw = (packet: RenderPublication, displayFrameId: number) =>
      renderer.draw({ publication: encodeRenderPublication(packet), displayFrameId });

    // The material is registered by its row before the texture is held: it waits.
    expect(held(material).ok).toBe(true);
    spawnBox(source, mesh, material);
    expect(draw(source.publish([mesh]), 1).ok).toBe(true);
    const local = () =>
      [...(base.state.attachedWorld as World).query({ read: [MeshRenderer] }).unwrap()][0]?.get(
        MeshRenderer,
      ).materials[0] as number;
    const values = () =>
      (
        assets.read(local() as never).unwrap() as {
          readonly values: {
            readonly baseColor: ArrayLike<number>;
            readonly baseColorTexture?: { readonly texture?: number };
          };
        }
      ).values;
    expect(values().baseColorTexture).toBeUndefined();

    // A newer value patch arrives while it waits.
    const patch = {
      handle: material,
      base: 1,
      revision: 2,
      fields: { values: { baseColor: [0.25, 1, 0.25, 1], baseColorTexture: { texture } } },
      removed: [],
      ranges: [],
    };
    expect(draw(source.publish([], { assetPatches: [patch] }), 2).ok).toBe(true);
    expect(Array.from(values().baseColor)).toEqual([0.25, 1, 0.25, 1]);
    expect(values().baseColorTexture).toBeUndefined();

    // The texture arrives: the material binds it and keeps the patched colour.
    expect(held(texture).ok).toBe(true);
    expect(draw(source.publish(), 3).ok).toBe(true);
    expect(values().baseColorTexture?.texture).toBeGreaterThan(0);
    expect(Array.from(values().baseColor)).toEqual([0.25, 1, 0.25, 1]);

    await renderer.dispose();
    source.assets.dispose();
    assets.dispose();
  });

  it('keeps a value patch on a material that samples a render target when the target changes', async () => {
    const assets = new AssetRegistry();
    const base = createBaseRenderer(1);
    let localSources = 0;
    Object.assign(base.renderer, {
      createRenderTarget: () => ok({}),
      resizeRenderTarget: () => ok(undefined),
      destroyRenderTarget: () => ok(undefined),
      createRenderTargetTextureSource: () => {
        localSources += 1;
        return ok({
          kind: 'render-texture-source',
          owner: 'receiver',
          id: localSources,
          source: 'target',
        });
      },
    });
    const identity = { source: 'worker-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
    });
    const source = createSource(identity);
    const mesh = source.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as number;
    const token = { kind: 'render-texture-source', owner: 'publisher', id: 1, source: 'target' };
    // The contract declares the texture parameter; the published value samples the target.
    const placeholder = source.assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array(16),
      } as never)
      .unwrap() as number;
    const material = source.assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: { texture: placeholder },
        } as never),
      )
      .unwrap() as number;
    spawnBox(source, mesh, material);
    const target = {};
    const targets = (width: number) => ({
      targets: [{ id: 1, token: target, descriptor: { width, height: 4 } }],
      targetSources: [
        { token, target, options: { aspect: 'color', dimension: '2d', mipLevel: 0 } },
      ],
    });
    const draw = (packet: RenderPublication, displayFrameId: number) =>
      renderer.draw({ publication: encodeRenderPublication(packet), displayFrameId });
    const first = source.publish([mesh], targets(4) as never);
    const sampled = {
      ...(source.assets.read(material as never).unwrap() as object),
      values: { baseColor: [1, 1, 1, 1], baseColorTexture: { source: token } },
    };
    expect(
      draw(
        {
          ...first,
          assets: [...first.assets, { handle: material, revision: 1, value: sampled as never }],
        },
        1,
      ).ok,
    ).toBe(true);
    const local = [
      ...(base.state.attachedWorld as World).query({ read: [MeshRenderer] }).unwrap(),
    ][0]?.get(MeshRenderer).materials[0] as number;
    const values = () =>
      (
        assets.read(local as never).unwrap() as {
          readonly values: {
            readonly baseColor: ArrayLike<number>;
            readonly baseColorTexture?: { readonly source?: { readonly owner?: string } };
          };
        }
      ).values;
    expect(values().baseColorTexture?.source?.owner).toBe('receiver');

    const patch = {
      handle: material,
      base: 1,
      revision: 2,
      fields: { values: { baseColor: [0.25, 1, 0.25, 1], baseColorTexture: { source: token } } },
      removed: [],
      ranges: [],
    };
    expect(draw(source.publish([], { assetPatches: [patch], ...targets(4) } as never), 2).ok).toBe(
      true,
    );
    expect(Array.from(values().baseColor)).toEqual([0.25, 1, 0.25, 1]);
    expect(values().baseColorTexture?.source?.owner).toBe('receiver');

    // The target is resized: the material binds its new source and keeps the patched colour.
    expect(draw(source.publish([], targets(8) as never), 3).ok).toBe(true);
    expect(values().baseColorTexture?.source?.owner).toBe('receiver');
    expect(Array.from(values().baseColor)).toEqual([0.25, 1, 0.25, 1]);

    await renderer.dispose();
    source.assets.dispose();
    assets.dispose();
  });

  it('carries light components, Light Function atlas settings and asset GUIDs to the replica World', async () => {
    const assets = new AssetRegistry();
    const base = createBaseRenderer(1);
    const identity = { source: 'lf-worker-bridge-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
    });
    const source = createSource(identity);
    const genGuid = '01950000-0000-7000-8000-000000000f01';
    const texture = source.assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array([255, 0, 0, 255]),
      } as never)
      .unwrap() as number;
    const lightFunction = source.assets
      .create(
        Materials.lightFunction({
          module: 'test::lf_worker',
          parameters: [{ name: 'maskTex', type: 'texture' }],
          values: { maskTex: { texture: texture as never } },
        }) as never,
      )
      .unwrap() as number;
    source.world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 2] } },
        { component: RectAreaLight, data: { width: 3, height: 2 } },
        { component: LightFunction, data: { material: lightFunction, rollDeg: 15 } as never },
      )
      .unwrap();
    const published = source.publish([texture, lightFunction]);
    const packet = {
      ...published,
      assets: published.assets.map((row) =>
        row.handle === texture ? { ...row, guid: genGuid } : row,
      ),
      metadata: {
        ...published.metadata,
        lightFunctionAtlasSettings: {
          enabled: true,
          format: 'rgba16float',
          edgeSize: 4,
          slotResolution: 128,
          debugPreview: false,
          debugPreviewLayout: { rightPx: 16, topPx: 16, sizePx: 160, gridOpacity: 0.35 },
        },
      },
    } as unknown as RenderPublication;
    expect(
      renderer.draw({ publication: encodeRenderPublication(packet), displayFrameId: 1 }).ok,
    ).toBe(true);

    const replicaWorld = base.state.attachedWorld as World;
    const settings = readLightFunctionAtlasSettings(replicaWorld);
    expect(settings.format).toBe('rgba16float');
    expect(settings.edgeSize).toBe(4);
    const rectRows = [...replicaWorld.query({ read: [RectAreaLight, LightFunction] }).unwrap()];
    expect(rectRows).toHaveLength(1);
    expect(rectRows[0]?.get(RectAreaLight).width).toBeCloseTo(3.0);
    expect(rectRows[0]?.get(LightFunction).rollDeg).toBeCloseTo(15);
    const localMaterial = rectRows[0]?.get(LightFunction).material as number;
    expect(assets.read(localMaterial as never).ok).toBe(true);
    const findByGuid = (assets as unknown as { findByGuid?: (guid: string) => unknown }).findByGuid;
    expect(findByGuid?.(genGuid)).toBeDefined();

    await renderer.dispose();
    source.assets.dispose();
    assets.dispose();
  });

  it('renders through the camera the source World names as active, and follows its withdrawal', async () => {
    const assets = new AssetRegistry();
    const base = createBaseRenderer(1);
    const identity = { source: 'active-camera-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer: base.renderer,
      assets,
      identity,
    });
    const source = createSource(identity);
    const camera = (fov: number) =>
      source.world
        .spawn({ component: Transform, data: {} }, { component: Camera, data: { fov } as never })
        .unwrap() as number;
    const game = camera(0.5);
    const observer = camera(0.9);
    const draw = (activeCamera: object | undefined, frame: number) => {
      const published = source.publish();
      const packet = {
        ...published,
        metadata: { ...published.metadata, ...(activeCamera ? { activeCamera } : {}) },
      } as unknown as RenderPublication;
      expect(
        renderer.draw({ publication: encodeRenderPublication(packet), displayFrameId: frame }).ok,
      ).toBe(true);
    };
    const replicaWorld = () => base.state.attachedWorld as World;
    const fovOf = (entity: number | undefined) =>
      entity === undefined
        ? undefined
        : replicaWorld()
            .get(entity as never, Camera)
            .unwrap().fov;

    draw({ entity: observer, viewEntity: game }, 1);
    const active = getActiveCamera(replicaWorld());
    expect(fovOf(active?.entity)).toBeCloseTo(0.9);
    expect(fovOf(active?.viewEntity)).toBeCloseTo(0.5);

    draw({ entity: game }, 2);
    expect(fovOf(getActiveCamera(replicaWorld())?.entity)).toBeCloseTo(0.5);
    expect(getActiveCamera(replicaWorld())?.viewEntity).toBeUndefined();

    draw(undefined, 3);
    expect(getActiveCamera(replicaWorld())).toBeUndefined();

    await renderer.dispose();
    source.assets.dispose();
    assets.dispose();
  });

  it('replicates restored subsystems, binds PlanarReflection/CubeCamera targets, applies transparentSort, and forwards adapted VFX features and canvasFrames', async () => {
    const assets = new AssetRegistry();
    let attachedWorld: World | undefined;
    const syncedCanvasFrames: unknown[] = [];
    const forwardedFeatures: unknown[] = [];
    let createdTargetId = 0;
    const baseRenderer = {
      attach: vi.fn((world: World) => {
        attachedWorld = world;
        return ok({ dispose: vi.fn() } as unknown as RenderWorldLease);
      }),
      draw: vi.fn(() =>
        ok({
          frameId: 1,
          deviceGeneration: 1,
          backendId: 'webgpu',
          completed: Promise.resolve(ok(undefined)),
        } as unknown as FrameReceipt),
      ),
      createRenderTarget: vi.fn((descriptor: unknown) => {
        createdTargetId += 1;
        return ok({ localTargetId: createdTargetId, descriptor } as unknown as RenderTarget);
      }),
      resizeRenderTarget: vi.fn(() => ok(undefined)),
      destroyRenderTarget: vi.fn(),
      createRenderTargetTextureSource: vi.fn((target: unknown) => ok({ target })),
      syncPublishedCanvasFrames: vi.fn((frames: unknown) => {
        syncedCanvasFrames.push(frames);
      }),
      setPublishedFeatures: vi.fn(
        (rows: readonly { readonly identity: string; readonly data: unknown }[]) => {
          forwardedFeatures.push(...rows);
          return new Set(['forgeax.vfx.gpu-particles']);
        },
      ),
      collectFeatureSourceFeedback: vi.fn(() => [
        {
          identity: 'forgeax.vfx.gpu-particles',
          feedback: { completedEpoch: 7 },
          submission: { works: ['vfx.sim'] },
        },
      ]),
      inspect: vi.fn(() => ({
        state: 'alive',
        renderArchitecture: 'kernel',
        frame: { frameId: 1, deviceGeneration: 1, width: 64, height: 64 },
        capabilities: { backendKind: 'webgpu', storageBuffer: true },
      })),
      dispose: vi.fn(async () => ok(undefined)),
    } as unknown as Renderer;

    const identity = { source: 'all-subsystems-worker-test', epoch: 1 };
    const { renderer } = createKernelPublishedRendererAdapter({
      baseRenderer,
      assets,
      identity,
    });

    const source = createSource(identity);
    const meshHandle = source.assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap() as number;
    const matHandle = source.assets
      .create(Materials.standard({ baseColor: [0.9, 0.5, 0.3, 0.45] }) as never)
      .unwrap() as number;
    const decalMatHandle = source.assets
      .create(Materials.decal({ baseColor: [0.9, 0.2, 0.1, 1] }) as never)
      .unwrap() as number;
    const fogDensityHandle = source.assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
        format: 'r8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array(64).fill(128),
      } as never)
      .unwrap() as number;

    const planarTargetToken = { kind: 'pub-planar-target' } as unknown as RenderTarget;
    const cubeTargetToken = { kind: 'pub-cube-target' } as unknown as RenderTarget;
    const planarTargetRef = source.world.internSharedRef('RenderTarget', planarTargetToken);
    const cubeTargetRef = source.world.internSharedRef('RenderTarget', cubeTargetToken);

    source.world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: GlobalTransform, data: { world: AT_X5 } },
        { component: MeshFilter, data: { assetHandle: meshHandle } as never },
        { component: MeshRenderer, data: { materials: [matHandle] } as never },
        { component: ShadowParticipation, data: { receive: false } as never },
        { component: CapsuleShadow, data: {} as never },
      )
      .unwrap() as number;

    const camEntity = source.world
      .spawn(
        { component: Transform, data: { pos: [0, 2, 10] } },
        { component: GlobalTransform, data: { world: AT_X5 } },
        {
          component: Camera,
          data: {
            antialias: ANTIALIAS_TEMPORAL_UPSCALER,
            transparency: TRANSPARENCY_WEIGHTED_BLENDED,
            exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
            compensationEv: 0.5,
          } as never,
        },
        { component: CameraView, data: { order: 0 } as never },
        {
          component: PlanarReflection,
          data: { target: planarTargetRef, resolutionScale: 0.5 } as never,
        },
        { component: AmbientOcclusion, data: { enabled: true, radius: 1.2 } as never },
        { component: ScreenSpaceReflection, data: { maxDistance: 24 } as never },
        { component: DepthOfField, data: { focusDistance: 6 } as never },
      )
      .unwrap() as number;

    const cubeEntity = source.world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 0] } },
        { component: GlobalTransform, data: { world: AT_X5 } },
        { component: CubeCamera, data: { target: cubeTargetRef, near: 0.2, far: 40 } as never },
      )
      .unwrap() as number;

    const dirLightEntity = source.world
      .spawn(
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: AT_X5 } },
        {
          component: DirectionalLight,
          data: { intensity: 2, lightShaftBloom: true, bloomScale: 1.8 },
        },
      )
      .unwrap() as number;

    source.world
      .spawn(
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: AT_X5 } },
        { component: PointLight, data: { color: [1, 0.5, 0.25], intensity: 4 } as never },
        { component: PointLightShadow, data: { mapSize: 256 } as never },
      )
      .unwrap();

    source.world
      .spawn(
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: AT_X5 } },
        {
          component: SpotLight,
          data: { castShadow: true, innerConeDeg: 15, outerConeDeg: 30 } as never,
        },
      )
      .unwrap();

    source.world
      .spawn(
        { component: Atmosphere, data: {} as never },
        { component: PostProcessParams, data: {} as never },
      )
      .unwrap();

    source.world
      .spawn({
        component: VolumetricFog,
        data: {
          sampling: VolumetricFogSamplingValue.density,
          density: fogDensityHandle,
          light: dirLightEntity,
        } as never,
      })
      .unwrap();

    source.world
      .spawn(
        { component: Transform, data: { pos: [0, 2, 0] } },
        { component: GlobalTransform, data: { world: AT_X5 } },
        {
          component: ReflectionProbe,
          data: { resolution: 128, boxProjection: true } as never,
        },
      )
      .unwrap();

    source.world
      .spawn(
        { component: Transform, data: { pos: [2, 0, 0] } },
        { component: GlobalTransform, data: { world: AT_X5 } },
        {
          component: ProjectedDecal,
          data: { material: decalMatHandle, opacity: 0.9 } as never,
        },
      )
      .unwrap();

    const basePacket = source.publish([meshHandle, matHandle, decalMatHandle, fogDensityHandle], {
      transparentSort: { mode: 2, yzAlpha: 0.75 },
      canvasFrames: [
        {
          id: 9,
          version: 3,
          flipY: true,
          disposed: false,
          frame: { width: 16, height: 16, close: vi.fn() } as never,
        },
      ],
      targets: [
        {
          id: 1,
          token: planarTargetToken,
          descriptor: {
            shape: '2d',
            width: 128,
            height: 128,
            format: 'rgba16float',
          } as never,
        },
        {
          id: 2,
          token: cubeTargetToken,
          descriptor: {
            shape: 'cube',
            width: 64,
            height: 64,
            format: 'rgba16float',
          } as never,
        },
      ],
      features: [
        {
          identity: 'forgeax.vfx.gpu-particles',
          data: { epoch: 7, intents: [{ id: 1 }] },
        },
        {
          identity: 'custom.uninstalled-feature',
          data: { ping: 1 },
        },
      ],
    });
    const packet = {
      ...basePacket,
      metadata: {
        ...basePacket.metadata,
        cameras: [
          {
            ...basePacket.metadata.cameras[0],
            entityKey: camEntity,
          },
        ],
        auxiliaryCameras: [
          {
            ...basePacket.metadata.cameras[0],
            entityKey: camEntity,
            target: planarTargetToken,
            planarReflection: {
              normal: new Float32Array([0, 1, 0]),
              distance: 0,
              clipBias: 0.001,
              distortion: 0.02,
              resolutionScale: 0.5,
              generateMipmaps: true,
              distanceFadeStartM: 2,
              distanceFadeEndM: 20,
              angleFadeStartDegrees: 5,
              angleFadeEndDegrees: 80,
              captureCullMask: 0xffff_ffff,
              captureExtraFovDegrees: 0,
              updateIntervalFrames: 1,
              requestVersion: 1,
            },
          },
        ],
        cubeCameras: [
          {
            entityKey: cubeEntity,
            target: cubeTargetToken,
            position: [0, 1, 0],
            near: 0.2,
            far: 40,
            updateIntent: 'once',
            requestVersion: 1,
            faceBudget: 6,
          },
        ],
      },
    } as unknown as RenderPublication;

    const submittedFeatures: {
      readonly id: string;
      readonly feedback: unknown;
      readonly submission: unknown;
    }[] = [];
    const drawRes = renderer.draw({
      publication: encodeRenderPublication(packet),
      displayFrameId: 1,
      onFeatureSourceSubmitted: (id, feedback, submission) => {
        submittedFeatures.push({ id, feedback, submission });
      },
    });

    expect(drawRes.ok).toBe(true);
    expect(attachedWorld).toBeDefined();
    if (attachedWorld !== undefined) {
      const camRows = [
        ...attachedWorld
          .query({
            read: [
              Camera,
              CameraView,
              PlanarReflection,
              AmbientOcclusion,
              ScreenSpaceReflection,
              DepthOfField,
            ],
          })
          .unwrap(),
      ];
      expect(camRows).toHaveLength(1);
      const camRow = camRows[0];
      expect(camRow).toBeDefined();
      if (camRow !== undefined) {
        const cam = camRow.get(Camera);
        expect(cam.antialias).toBe(ANTIALIAS_TEMPORAL_UPSCALER);
        expect(cam.transparency).toBe(TRANSPARENCY_WEIGHTED_BLENDED);
        expect(cam.exposureMode).toBe(CAMERA_EXPOSURE_MODE_AUTO);
        expect(cam.compensationEv).toBeCloseTo(0.5);
        expect(camRow.get(AmbientOcclusion).radius).toBeCloseTo(1.2);
        expect(camRow.get(ScreenSpaceReflection).maxDistance).toBeCloseTo(24);
        expect(camRow.get(DepthOfField).focusDistance).toBeCloseTo(6);
        const [sun] = attachedWorld.query({ read: [DirectionalLight] }).unwrap();
        expect(sun?.get(DirectionalLight).bloomScale).toBeCloseTo(1.8);
        const pr = camRow.get(PlanarReflection);
        expect(pr.resolutionScale).toBeCloseTo(0.5);
        expect(pr.target).toBeGreaterThan(0);
        const boundPlanarTarget = attachedWorld.sharedRefs
          .resolve<'RenderTarget', { readonly localTargetId?: number }>(pr.target as never)
          .unwrap();
        expect(boundPlanarTarget?.localTargetId).toBe(1);
      }

      const cubeRows = [...attachedWorld.query({ read: [CubeCamera] }).unwrap()];
      expect(cubeRows).toHaveLength(1);
      const cubeRow = cubeRows[0];
      expect(cubeRow).toBeDefined();
      if (cubeRow !== undefined) {
        const cc = cubeRow.get(CubeCamera);
        expect(cc.target).toBeGreaterThan(0);
        const boundCubeTarget = attachedWorld.sharedRefs
          .resolve<'RenderTarget', { readonly localTargetId?: number }>(cc.target as never)
          .unwrap();
        expect(boundCubeTarget?.localTargetId).toBe(2);
      }

      expect(getTransparentSortConfig(attachedWorld)).toEqual({ mode: 2, yzAlpha: 0.75 });

      expect(countRows(attachedWorld, [Atmosphere])).toBe(1);
      expect(countRows(attachedWorld, [PostProcessParams])).toBe(1);
      expect(countRows(attachedWorld, [VolumetricFog])).toBe(1);
      expect(countRows(attachedWorld, [ReflectionProbe])).toBe(1);
      expect(countRows(attachedWorld, [ProjectedDecal])).toBe(1);
      expect(
        countRows(attachedWorld, [MeshFilter, MeshRenderer, ShadowParticipation, CapsuleShadow]),
      ).toBe(1);
      expect(countRows(attachedWorld, [PointLight, PointLightShadow])).toBe(1);
      expect(countRows(attachedWorld, [SpotLight])).toBe(1);
    }

    // Adapted VFX RenderFeature forwarded to KernelRenderHost + real feedback/submission returned
    expect(
      forwardedFeatures.some(
        (f) => (f as { identity: string }).identity === 'forgeax.vfx.gpu-particles',
      ),
    ).toBe(true);
    const vfxSubmitted = submittedFeatures.find((f) => f.id === 'forgeax.vfx.gpu-particles');
    expect(vfxSubmitted?.feedback).toEqual({ completedEpoch: 7 });
    expect(vfxSubmitted?.submission).toEqual({ works: ['vfx.sim'] });
    expect(syncedCanvasFrames).toHaveLength(1);

    await renderer.dispose();
    source.assets.dispose();
    assets.dispose();
  });
});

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
      kernelRenderer: {},
    };
    const timing = { enabled: true } as never;
    const profiler = { beginFrame: vi.fn() } as never;
    hostMocks.createKernelCompatRenderer.mockResolvedValueOnce(ok(fakeKernel));
    const kernelResult = await constructWorkerRendererHost({
      canvas,
      rendererOptions: {
        renderBackend: 'auto',
        outputColorSpace: 'display-p3',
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
      outputColorSpace: 'display-p3',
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
    // The device is the one the kernel reported through its own observer contract.
    hostMocks.createKernelCompatRenderer.mockResolvedValueOnce(
      ok({ ...fakeKernel, kernelRenderer: { ownedGpuDevice: nativeDevice } }),
    );
    const nativeResult = await constructWorkerRendererHost({
      canvas,
      rendererOptions: { renderBackend: 'webgpu' },
      bundler: undefined,
    });
    expect(nativeResult.gpuDevice).toBe(nativeDevice);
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
