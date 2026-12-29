import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// Dawn WebGPU E2E verification for the two restored & adapted RenderKernel subsystems:
// 1. Real GPU Viewport Hit Proxy via `createKernelCompatRenderer` (without CPU `pickViewportHit`).
// 2. Real GPU Cloth & Flesh Deformation (`createClothFeature`, `createFleshFeature`,
//    `GpuMeshVertexSource` consumer binding) on BOTH compute storage path AND storage-less
//    `deformation-texture` raster fallback path.

import { type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  bakeClothSurface,
  bakeFlesh,
  createMeshBuilder,
  createPrimitiveMesh,
} from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  Camera,
  clothPoseWriter,
  fleshPoseWriter,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  type RenderFeature,
  TONEMAP_NONE,
} from '@forgeax/engine-render';
import { KernelRenderHost } from '@forgeax/engine-render/kernel';
import { Cloth, Flesh, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

const TEST_MESH_GUID = '019fb265-1819-7000-8000-00000000d3f0';

/** Associate a source GUID with an in-memory runtime mesh handle in tests (matching Pack adoption). */
function assignTestMeshGuid(assets: object, handle: number, guid: string): void {
  const key = Symbol.for('forgeax.assets.runtime-records');
  const owners = (
    globalThis as Record<
      symbol,
      WeakMap<object, { readonly origins: Map<number, unknown> }> | undefined
    >
  )[key];
  owners?.get(assets)?.origins.set(handle, { guid, kind: 'mesh', revision: 1 });
}

function createQuadMesh(half = 0.45) {
  return createMeshBuilder({
    attributes: {
      position: Float32Array.of(-half, -half, 0, half, -half, 0, half, half, 0, -half, half, 0),
      normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1),
      uv: Float32Array.of(0, 0, 1, 0, 1, 1, 0, 1),
      tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
    },
    indices: Uint16Array.of(0, 1, 2, 0, 2, 3),
  })
    .build()
    .unwrap();
}

function sampleRgba(
  bytes: Uint8Array,
  width: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const offset = (y * width + x) * 4;
  return [
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  ];
}

function wrapFeatureStorageLess<T>(feature: RenderFeature<T>): RenderFeature<T> {
  return {
    ...feature,
    plan(data, ctx) {
      return feature.plan(data, {
        ...ctx,
        caps: { ...ctx.caps, compute: false, storageBuffer: false },
      });
    },
  };
}

describe('RenderKernel GPU Viewport Hit Proxy & Cloth/Flesh Deformation (Dawn WebGPU)', () => {
  it('picks overlapping meshes with depth occlusion and misses background via real GPU Hit Proxy without pickViewportHit', async () => {
    const compatRes = await createKernelCompatRenderer(null, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 128,
      height: 128,
    });
    expect(compatRes.ok).toBe(true);
    if (!compatRes.ok) return;
    const { renderer, assets } = compatRes.value;
    const errors: unknown[] = [];
    renderer.onError((error) => errors.push(error));

    try {
      const world = new World({ assets });
      const sphereMesh = assets.create(createPrimitiveMesh('sphere').unwrap()).unwrap();
      const redMat = assets.create(Materials.unlit([1, 0.1, 0.1, 1])).unwrap();
      const blueMat = assets.create(Materials.unlit([0.1, 0.2, 1, 1])).unwrap();

      const frontEntity = world
        .spawn(
          {
            component: Transform,
            data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [0.6, 0.6, 0.6] },
          },
          { component: MeshFilter, data: { assetHandle: sphereMesh } },
          { component: MeshRenderer, data: { materials: [redMat] } },
        )
        .unwrap();

      const backEntity = world
        .spawn(
          {
            component: Transform,
            data: { pos: [0.6, 0, -1.5], quat: [0, 0, 0, 1], scale: [1.1, 1.1, 1.1] },
          },
          { component: MeshFilter, data: { assetHandle: sphereMesh } },
          { component: MeshRenderer, data: { materials: [blueMat] } },
        )
        .unwrap();

      const camQ = quat.create();
      quat.fromLookAt(camQ, [0, 0, 3.5], [0, 0, 0], [0, 1, 0]);
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 3.5], quat: camQ, scale: [1, 1, 1] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
            tonemap: TONEMAP_NONE,
            antialias: 0,
            bloom: 0,
            clearColor: [0, 0, 0, 1],
          },
        },
      );

      const lease = renderer.attach(world).unwrap();

      // Warmup frame to settle scene upload.
      const warmup = renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).unwrap();
      expect((await warmup.completed).ok).toBe(true);

      // Helper matching a live viewport frame loop: draws frames until async Hit Proxy shader/pipeline
      // preparation completes and the pick resolves (bounded to at most 8 frames).
      const pickWithLoop = async (
        x: number,
        y: number,
        afterFrameId: number,
        deviceGeneration: number,
      ) => {
        const promise = renderer.requestViewportHit({
          x,
          y,
          width: 128,
          height: 128,
          afterFrameId,
          worldIdentity: world.identity,
          deviceGeneration,
        });
        let settled: Awaited<typeof promise> | undefined;
        let lastFrameId = afterFrameId;
        let drawsUsed = 0;
        const tracked = promise.then((value) => {
          settled = value;
          return value;
        });
        for (let i = 0; i < 30 && settled === undefined; i++) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          if (settled !== undefined) break;
          const drawn = renderer
            .draw({ source: lease, sampleTimeSeconds: 0.016 * (lastFrameId + 1) })
            .unwrap();
          expect((await drawn.completed).ok).toBe(true);
          lastFrameId = drawn.frameId;
          drawsUsed += 1;
        }
        return { result: await tracked, lastFrameId, drawsUsed };
      };

      // 1. Center pixel hits front sphere (occluding back sphere).
      const centerPick = await pickWithLoop(64, 64, warmup.frameId, warmup.deviceGeneration);
      expect(centerPick.result).toEqual({
        kind: 'hit',
        entity: frontEntity,
        frameId: expect.any(Number),
      });
      if (centerPick.result.kind === 'hit') {
        expect(centerPick.result.frameId).toBeGreaterThan(warmup.frameId);
      }

      // 2. Right-side pixel hits back sphere only (pipeline already cached -> 1 draw).
      const backPick = await pickWithLoop(92, 64, centerPick.lastFrameId, warmup.deviceGeneration);
      expect(backPick.result).toEqual({
        kind: 'hit',
        entity: backEntity,
        frameId: backPick.lastFrameId,
      });
      expect(backPick.drawsUsed).toBe(1);

      // 3. Corner pixel misses background.
      const missPick = await pickWithLoop(4, 4, backPick.lastFrameId, warmup.deviceGeneration);
      expect(missPick.result).toEqual({
        kind: 'miss',
        entity: null,
        frameId: missPick.lastFrameId,
      });
      expect(missPick.drawsUsed).toBe(1);

      // 4. Stale device generation & AbortSignal cancellation.
      const staleGen = await renderer.requestViewportHit({
        x: 64,
        y: 64,
        width: 128,
        height: 128,
        afterFrameId: missPick.lastFrameId,
        worldIdentity: world.identity,
        deviceGeneration: warmup.deviceGeneration + 99,
      });
      expect(staleGen).toEqual({ kind: 'stale', reason: 'device-generation' });

      const abort = new AbortController();
      const cancelledPromise = renderer.requestViewportHit(
        {
          x: 64,
          y: 64,
          width: 128,
          height: 128,
          afterFrameId: missPick.lastFrameId,
          worldIdentity: world.identity,
          deviceGeneration: warmup.deviceGeneration,
        },
        abort.signal,
      );
      abort.abort();
      expect(await cancelledPromise).toEqual({ kind: 'stale', reason: 'cancelled' });

      expect(errors).toEqual([]);
      lease.dispose();
    } finally {
      await renderer.dispose();
    }
  }, 60_000);

  it.each([
    { mode: 'cloth-compute', volume: false, storageLess: false },
    { mode: 'cloth-texture-fallback', volume: false, storageLess: true },
    { mode: 'flesh-compute', volume: true, storageLess: false },
    { mode: 'flesh-texture-fallback', volume: true, storageLess: true },
  ] as const)('renders GPU deformed mesh pixels and vertex readback for $mode', async ({
    volume,
    storageLess,
  }) => {
    const observedPositions: Float32Array[] = [];
    let wantObserve = true;
    const observeVertex = {
      index: 0,
      requested: () => wantObserve,
      accept: (_surface: string, position: Float32Array) => {
        observedPositions.push(Float32Array.from(position));
        wantObserve = false;
      },
    };
    const baseFeature = volume
      ? KernelRenderHost.createFleshFeature({ observeVertex })
      : KernelRenderHost.createClothFeature({ observeVertex });
    const feature = storageLess ? wrapFeatureStorageLess(baseFeature) : baseFeature;

    const compatRes = await createKernelCompatRenderer(null, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 128,
      height: 128,
      features: [feature as RenderFeature<unknown>],
    });
    expect(compatRes.ok).toBe(true);
    if (!compatRes.ok) return;
    const { renderer, assets } = compatRes.value;
    const errors: unknown[] = [];
    renderer.onError((error) => errors.push(error));

    try {
      const world = new World({ assets });
      world.components.register(MeshFilter).unwrap();
      world.components.register(volume ? Flesh : Cloth).unwrap();
      const quadMesh = createQuadMesh(0.45);
      const meshHandle = assets.create(quadMesh).unwrap();
      assignTestMeshGuid(assets, meshHandle, TEST_MESH_GUID);
      const redMat = assets.create(Materials.unlit([1, 0, 0, 1])).unwrap();

      let entity: EntityHandle;
      let restNodes: number[];
      if (!volume) {
        restNodes = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0];
        const clothAsset = bakeClothSurface(
          TEST_MESH_GUID,
          quadMesh,
          restNodes,
          [0, 1, 2, 0, 2, 3],
        ).unwrap();
        const clothHandle = assets.create(clothAsset).unwrap();
        entity = world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: MeshFilter, data: { assetHandle: meshHandle } },
            { component: MeshRenderer, data: { materials: [redMat] } },
            { component: Cloth, data: { asset: clothHandle } },
          )
          .unwrap();
      } else {
        // Single positively-oriented tetrahedron enclosing [-0.45, 0.45]^2 x {0}.
        restNodes = [-2, -2, -1, 4, -2, -1, -2, 4, -1, 0, 0, 3];
        const fleshAsset = bakeFlesh(TEST_MESH_GUID, quadMesh, restNodes, [0, 1, 2, 3]).unwrap();
        const fleshHandle = assets.create(fleshAsset).unwrap();
        entity = world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: MeshFilter, data: { assetHandle: meshHandle } },
            { component: MeshRenderer, data: { materials: [redMat] } },
            { component: Flesh, data: { asset: fleshHandle } },
          )
          .unwrap();
      }

      const camQ = quat.create();
      quat.fromLookAt(camQ, [0, 0, 4], [0, 0, 0], [0, 1, 0]);
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 4], quat: camQ, scale: [1, 1, 1] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
            tonemap: TONEMAP_NONE,
            antialias: 0,
            bloom: 0,
            clearColor: [0, 0, 0, 1],
          },
        },
      );

      const lease = renderer.attach(world).unwrap();

      // Frame 1: rest pose -> quad sits centered around (0, 0, 0).
      expect(renderer.requestObservation?.(['final-display']).ok).toBe(true);
      const f1 = renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).unwrap();
      expect((await f1.completed).ok).toBe(true);
      // Rest vertex 0 is at (-0.45, -0.45, 0).
      await expect.poll(() => observedPositions.length).toBeGreaterThanOrEqual(1);
      expect(observedPositions[0]?.[0]).toBeCloseTo(-0.45, 2);

      const obs1 = await renderer.observe(f1, { include: ['final-display'] });
      expect(obs1.ok).toBe(true);
      if (obs1.ok) {
        const bytes = obs1.value.observations?.find((o) => o.domain === 'final-display')?.bytes;
        expect(bytes).toBeDefined();
        if (bytes) {
          const center = sampleRgba(bytes, 128, 64, 64);
          const right = sampleRgba(bytes, 128, 108, 64);
          expect(center[0]).toBeGreaterThan(200);
          expect(center[2]).toBeLessThan(40);
          expect(right[0]).toBeLessThan(30);
        }
      }

      // Publish displaced pose: shift all control nodes by +1.5 in X.
      const shifted = Float32Array.from(restNodes);
      for (let i = 0; i < shifted.length; i += 3) shifted[i] = (shifted[i] ?? 0) + 1.5;
      if (!volume) {
        clothPoseWriter(world, entity).unwrap()(1, shifted).unwrap();
      } else {
        fleshPoseWriter(world, entity).unwrap()(1, shifted).unwrap();
      }
      wantObserve = true;

      // Frame 2: deformed pose -> quad shifted right to x = +1.5.
      expect(renderer.requestObservation?.(['final-display']).ok).toBe(true);
      const f2 = renderer.draw({ source: lease, sampleTimeSeconds: 0.032 }).unwrap();
      expect((await f2.completed).ok).toBe(true);
      const obs2 = await renderer.observe(f2, { include: ['final-display'] });
      expect(obs2.ok).toBe(true);
      if (obs2.ok) {
        const bytes = obs2.value.observations?.find((o) => o.domain === 'final-display')?.bytes;
        expect(bytes).toBeDefined();
        if (bytes) {
          const center = sampleRgba(bytes, 128, 64, 64);
          const right = sampleRgba(bytes, 128, 106, 64);
          // Center is now dark background, right side is bright red deformed quad!
          expect(center[0]).toBeLessThan(30);
          expect(right[0]).toBeGreaterThan(200);
          expect(right[2]).toBeLessThan(40);
        }
      }
      // Observed vertex 0 shifted from -0.45 to +1.05!
      await expect.poll(() => observedPositions.length).toBeGreaterThanOrEqual(2);
      expect(observedPositions[observedPositions.length - 1]?.[0]).toBeCloseTo(1.05, 2);

      expect(errors).toEqual([]);
      lease.dispose();
    } finally {
      await renderer.dispose();
    }
  }, 60_000);
});
