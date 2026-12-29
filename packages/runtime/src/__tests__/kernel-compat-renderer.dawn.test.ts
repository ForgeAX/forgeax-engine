// Dawn WebGPU E2E verification for `createKernelCompatRenderer` (`Renderer`-compatible adapter
// over `KernelRenderHost`): exercises attach/draw, frozen `displayMapping` camera mapping,
// `requestObservation(['final-display'])` + `observe()`, `requestViewportHit`, `inspect()`,
// and `debugDrawHost` / `featureHost` lifecycle cleanly on real GPU.

import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

describe('createKernelCompatRenderer (Wave 2 View/App compat adapter on Dawn WebGPU, { renderPlugins: [standard3dBrowserPlugin()] })', () => {
  it('submits frames with frozen displayMapping camera mapping, final-display observation readback, viewport hit picking, and kernel inspection', async () => {
    const compatRes = await createKernelCompatRenderer(null, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 128,
      height: 128,
      pickViewportHit: (world, req, mapping) => {
        expect(mapping.width).toBe(128);
        expect(mapping.height).toBe(128);
        expect(req.x).toBe(64);
        expect(req.y).toBe(64);
        const q = world.query({ read: [MeshFilter] }).unwrap();
        let hit: ReturnType<typeof world.spawn> extends { readonly value: infer E }
          ? E | null
          : never = null;
        q.forEach((row) => {
          hit ??= row.entity;
        });
        return hit;
      },
    });
    expect(compatRes.ok).toBe(true);
    if (!compatRes.ok) return;
    const { renderer, assets, host } = compatRes.value;

    try {
      const world = new World({ assets });
      const sphereMesh = assets.create(createPrimitiveMesh('sphere').unwrap()).unwrap();
      const redMat = assets
        .create(
          Materials.standard({ baseColor: [0.95, 0.2, 0.15, 1], metallic: 0.1, roughness: 0.4 }),
        )
        .unwrap();

      const sphereEntity = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          { component: MeshFilter, data: { assetHandle: sphereMesh } },
          { component: MeshRenderer, data: { materials: [redMat] } },
        )
        .unwrap();

      world.spawn({
        component: DirectionalLight,
        data: {
          direction: [-0.4, -0.8, -0.5],
          color: [1, 1, 1],
          intensity: 3.5,
          castShadow: false,
          mapSize: 256,
        },
      });
      world.spawn({
        component: Skylight,
        data: { color: new Float32Array([0.2, 0.25, 0.3]), intensity: 0.5 },
      });
      const camQ = quat.create();
      quat.fromLookAt(camQ, [0, 0, 3.2], [0, 0, 0], [0, 1, 0]);
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 3.2], quat: camQ, scale: [1, 1, 1] } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
        },
      );

      const lease = renderer.attach(world).unwrap();
      const submittedEvents: unknown[] = [];
      const unsub = renderer.subscribe((e) => {
        if (e.kind === 'frame-submitted') submittedEvents.push(e.receipt);
      });

      expect(renderer.requestObservation?.(['final-display']).ok).toBe(true);
      const receipt = renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).unwrap();
      expect((await receipt.completed).ok).toBe(true);
      expect(submittedEvents.length).toBe(1);
      expect(receipt.presentation).toBe('ready');
      expect(receipt.displayMapping).toBeDefined();
      if (receipt.displayMapping !== undefined) {
        expect(Object.isFrozen(receipt.displayMapping)).toBe(true);
        expect(receipt.displayMapping.camera?.projection).toBe('perspective');
        expect(receipt.displayMapping.camera?.viewMatrix.length).toBe(16);
        expect(receipt.displayMapping.camera?.projectionMatrix.length).toBe(16);
      }

      const obsRes = await renderer.observe(receipt, { include: ['final-display'] });
      expect(obsRes.ok).toBe(true);
      if (obsRes.ok) {
        const displayObs = obsRes.value.observations?.find((o) => o.domain === 'final-display');
        expect(displayObs).toBeDefined();
        expect(displayObs?.metadata.width).toBe(128);
        expect(displayObs?.metadata.height).toBe(128);
        const bytes = displayObs?.bytes ?? new Uint8Array();
        let redPixels = 0;
        for (let i = 0; i < bytes.length; i += 4) {
          if ((bytes[i] ?? 0) > (bytes[i + 2] ?? 0) + 30) redPixels += 1;
        }
        expect(redPixels).toBeGreaterThan(800);
      }

      const pickRes = await renderer.requestViewportHit?.({
        x: 64,
        y: 64,
        width: 128,
        height: 128,
        afterFrameId: receipt.frameId,
        worldIdentity: world.identity,
        deviceGeneration: receipt.deviceGeneration,
      });
      expect(pickRes?.kind).toBe('hit');
      if (pickRes?.kind === 'hit') {
        expect(pickRes.entity).toBe(sphereEntity);
      }

      const inspection = renderer.inspect() as unknown as Record<string, unknown>;
      expect(inspection.renderArchitecture).toBe('kernel');
      expect(inspection.state).toBe('alive');
      expect(host.ecsSource.lastSyncStats.trackedEntities).toBe(1);

      expect(renderer.getViewportOutput?.().effectiveMode).toBe('lit');
      expect(renderer.setViewportOutput?.('lit').ok).toBe(true);

      // An explicit second camera must supply both the pose and the projection.
      const otherCamera = world
        .spawn(
          { component: Transform, data: { pos: [2, 0, 6] } },
          { component: Camera, data: perspective({ fov: Math.PI / 2, aspect: 1, far: 320 }) },
        )
        .unwrap();
      const next = renderer
        .draw({ source: lease, camera: { entityKey: otherCamera }, sampleTimeSeconds: 0.032 })
        .unwrap();
      expect((await next.completed).ok).toBe(true);
      expect(next.displayMapping?.camera?.far).toBe(320);
      expect(next.displayMapping?.camera?.viewMatrix[12]).toBeCloseTo(-2);
      expect(next.displayMapping?.camera?.projectionMatrix[0]).toBeCloseTo(1);
      expect(receipt.displayMapping?.camera?.viewMatrix[12]).toBeCloseTo(0);
      expect(receipt.displayMapping?.camera?.projectionMatrix[0]).toBeCloseTo(Math.sqrt(3));

      unsub();
      lease.dispose();
    } finally {
      await renderer.dispose();
    }
  });
});
