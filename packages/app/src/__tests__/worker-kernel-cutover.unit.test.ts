import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createWorldReplicaSource } from '@forgeax/engine-ecs/replica';
import { createBoxGeometry, createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  type FrameReceipt,
  getActiveCamera,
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
} from '@forgeax/engine-render';
import {
  encodeRenderPublication,
  RENDER_WORLD_COMPONENTS,
  type RenderPublication,
} from '@forgeax/engine-render/internal';
import { EngineEnvironmentError } from '@forgeax/engine-runtime';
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
    .query({ read: read as never })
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
    // A static switch selects a cooked program, so the registry refuses the material without
    // the projection that names it. The source registry of this fixture holds no cooked
    // material, so plain materials hold the handles and the rows below stand for cooked ones.
    const value = (red: number) =>
      Materials.standard({
        baseColor: [red, 0, 0, 1],
        staticSwitches: { clearcoat: true },
      }) as never;
    const projection = {
      materialGuid: '019a50a5-0000-7000-8000-000000000725',
      publicationGeneration: 1,
      specializationKey: 'clearcoat',
      artifactHash: 'clearcoat',
      passes: [],
      runtimeValues: {},
      staticSelection: ['static-switch:clearcoat=true'],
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
