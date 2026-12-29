import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  Camera,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  TRANSPARENCY_SORTED,
  TRANSPARENCY_WEIGHTED_BLENDED,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

describe('kernel compat renderer: transparency, debug-draw host and bounds inspection', () => {
  it('wires inspect().transparency and OIT pass names from KernelRenderHost.getSubsystemsStatus()', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    registerPropagateTransforms(world);
    const meshHandle = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
    const alphaMat = assets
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
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          },
        }),
      )
      .unwrap();
    const cam = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: 1, near: 0.1, far: 100 }),
            transparency: TRANSPARENCY_WEIGHTED_BLENDED,
          },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [alphaMat] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 1] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [additiveMat] } },
      )
      .unwrap();
    world.update(1 / 60).unwrap();

    const created = await createKernelCompatRenderer(undefined, {
      assets,
      width: 64,
      height: 64,
      renderPlugins: [standard3dBrowserPlugin()],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { renderer } = created.value;
    try {
      const lease = renderer.attach(world).unwrap();
      expect(renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).ok).toBe(true);
      const oitInfo = renderer.inspect();
      expect(oitInfo.transparency).toMatchObject({
        requested: 'weighted-blended',
        resolved: 'weighted-blended',
        accumulatedDrawCount: 1,
        sortedDrawCount: 1,
      });
      expect(oitInfo.perFramePassNames).toEqual(
        expect.arrayContaining(['oit-accumulate', 'oit-composite']),
      );
      expect((oitInfo as unknown as { iblBinding?: { active: string } }).iblBinding?.active).toBe(
        'fallback',
      );

      world.set(cam, Camera, { transparency: TRANSPARENCY_SORTED }).unwrap();
      world.update(1 / 60).unwrap();
      expect(renderer.draw({ source: lease, sampleTimeSeconds: 0.032 }).ok).toBe(true);
      const sortedInfo = renderer.inspect();
      expect(sortedInfo.transparency).toMatchObject({
        requested: 'sorted',
        resolved: 'sorted',
        accumulatedDrawCount: 0,
        sortedDrawCount: 2,
      });
      expect(sortedInfo.perFramePassNames).not.toContain('oit-accumulate');
      const seenErrors: unknown[] = [];
      const unsubHost = created.value.debugDrawHost.onError((error) => seenErrors.push(error));
      expect(typeof unsubHost).toBe('function');
      expect(typeof (renderer as unknown as { onError?: unknown }).onError).toBe('function');
      unsubHost();
      lease.dispose();
    } finally {
      await renderer.dispose();
      assets.dispose();
    }
  });

  it('exposes configureStandard, detachScene, health, graph info, and observeCurrentFrame on debugDrawHost', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    registerPropagateTransforms(world);
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        { component: Camera, data: perspective({ fov: 1, near: 0.1, far: 100 }) },
      )
      .unwrap();
    world.update(1 / 60).unwrap();

    const created = await createKernelCompatRenderer(undefined, {
      assets,
      width: 32,
      height: 16,
      renderPlugins: [standard3dBrowserPlugin()],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { renderer, debugDrawHost } = created.value;
    try {
      debugDrawHost.configureStandard({ outputDither: false });
      expect(debugDrawHost.renderFeatureDiagnostics()).toEqual([]);
      expect(debugDrawHost.getCurrentGraphTarget('scene-color')).toBeUndefined();
      debugDrawHost.requestGraphTargetCapture({});

      // Before draw, observeCurrentFrame fails closed with observation-unavailable.
      const beforeDraw = await debugDrawHost.observeCurrentFrame({ semantic: 'linear-hdr' });
      expect(beforeDraw.ok).toBe(false);
      if (!beforeDraw.ok) {
        expect(beforeDraw.error.code).toBe('observation-unavailable');
      }

      const lease = renderer.attach(world).unwrap();
      const receipt = renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).unwrap();
      expect(receipt.deviceGeneration).toBe(0);
      expect(debugDrawHost.health()).toMatchObject({
        state: 'alive',
        deviceGeneration: receipt.deviceGeneration,
        frameId: receipt.frameId,
      });
      expect(Array.isArray(debugDrawHost.perFramePassNames)).toBe(true);
      expect(debugDrawHost.perFrameGraphInfo?.generation).toBeGreaterThanOrEqual(1);

      const observed = await debugDrawHost.observeCurrentFrame({ semantic: 'linear-hdr' });
      expect(observed.ok).toBe(true);
      if (observed.ok) {
        expect(observed.value.metadata.frameId).toBe(receipt.frameId - 1);
        expect(observed.value.metadata.format).toBe('rgba16float');
        expect(observed.value.metadata.pipelineId).toBe('forgeax::standard');
        expect(observed.value.metadata.size).toEqual({ width: 32, height: 16 });
        expect(observed.value.metadata.usage & 0x01).toBe(0x01);
        expect(observed.value.bytes.byteLength).toBe(32 * 16 * 8);
      }

      // Detaching the scene clears current world so subsequent observeCurrentFrame fails closed.
      debugDrawHost.detachScene(world);
      const afterDetach = await debugDrawHost.observeCurrentFrame({ semantic: 'linear-hdr' });
      expect(afterDetach.ok).toBe(false);
      lease.dispose();
    } finally {
      await renderer.dispose();
      assets.dispose();
    }
  });

  it('exposes renderer.bounds() for attached ECS entities and clears after disposal', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    registerPropagateTransforms(world);
    const boxHandle = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const meshEntity = world
      .spawn(
        { component: Transform, data: { pos: [2, 3, -4], scale: [2, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: boxHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    const cameraEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        { component: Camera, data: perspective({ fov: 1, near: 0.1, far: 100 }) },
      )
      .unwrap();
    world.update(1 / 60).unwrap();

    const created = await createKernelCompatRenderer(undefined, {
      assets,
      width: 32,
      height: 32,
      renderPlugins: [standard3dBrowserPlugin()],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { renderer } = created.value;
    try {
      const lease = renderer.attach(world).unwrap();
      expect(renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).ok).toBe(true);
      const bounds = renderer.bounds(world, meshEntity);
      expect(bounds).toBeDefined();
      expect(bounds?.min[0]).toBeCloseTo(1, 3);
      expect(bounds?.max[0]).toBeCloseTo(3, 3);
      expect(bounds?.min[1]).toBeCloseTo(2.5, 3);
      expect(bounds?.max[1]).toBeCloseTo(3.5, 3);
      expect(bounds?.min[2]).toBeCloseTo(-4.5, 3);
      expect(bounds?.max[2]).toBeCloseTo(-3.5, 3);
      // Entities without MeshFilter and unrelated worlds return undefined.
      expect(renderer.bounds(world, cameraEntity)).toBeUndefined();
      expect(renderer.bounds(new World(), meshEntity)).toBeUndefined();
      lease.dispose();
    } finally {
      await renderer.dispose();
      expect(renderer.bounds(world, meshEntity)).toBeUndefined();
      assets.dispose();
    }
  });
});
