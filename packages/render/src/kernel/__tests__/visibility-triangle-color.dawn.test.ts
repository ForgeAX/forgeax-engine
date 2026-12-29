import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  buildClusterLod,
  createTwoToneGabledHouseMesh,
} from '../../../../import/src/cluster-lod/index';
import { Camera, perspective } from '../../components/camera';
import { Materials, MeshFilter, MeshRenderer, Visibility, VisibilityStateValue } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

it('preserves local triangle colors when removing a different draw compacts the hit rows', async () => {
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const width = 320;
  const height = 192;
  try {
    world
      .spawn(
        { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: width / height, near: 0.1, far: 100 }),
        },
      )
      .unwrap();
    const geometry = assets.create(createPlaneGeometry(2, 2).unwrap()).unwrap();
    const material = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const spawn = (x: number) =>
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(x, 0, -4) } },
          { component: MeshFilter, data: { assetHandle: geometry } },
          { component: MeshRenderer, data: { materials: [material] } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
    // Disjoint silhouettes keep depth and coverage identical for every surviving hit.
    const left = spawn(-3.4);
    spawn(0);
    spawn(3.4);
    expect(host.setViewportOutputMode('visibility-triangles').effectiveMode).toBe(
      'visibility-triangles',
    );
    async function capture(ticket: number) {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      host
        .renderWorld(world, {
          width,
          height,
          deltaSeconds: 1 / 60,
          elapsedSeconds: ticket / 60,
          visibilityBufferShadeMode: 'fixed-value',
          readbackTicketId: ticket,
          visibilityHitReadbackTicketId: ticket + 1,
        })
        .unwrap();
      expect(host.getVisibilityBufferDiagnostics()?.active).toBe(true);
      const rgba = (await host.readbackTicket(ticket)).unwrap().pixels;
      const raw = (await host.readbackTicket(ticket + 1)).unwrap().pixels;
      expect(raw.byteLength).toBe(width * height * 8);
      return {
        rgba,
        pixels: new Uint32Array(rgba.buffer, rgba.byteOffset, width * height),
        ids: new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4),
      };
    }
    const before = await capture(1);
    world.set(left, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
    const after = await capture(3);
    let moved = 0;
    let mismatches = 0;

    for (let i = 0; i < width * height; i++) {
      if (!after.ids[2 * i] || before.ids[2 * i] === after.ids[2 * i]) continue;
      moved++;
      if (before.ids[2 * i + 1] !== after.ids[2 * i + 1] || before.pixels[i] !== after.pixels[i])
        mismatches++;
    }
    expect(moved).toBeGreaterThan(0);
    expect(mismatches).toBe(0);
    // Flat depth, away from silhouettes. Check the final display bytes against
    // two MurmurHash3 fmix32 vectors, including primitive zero (a valid hit).
    for (const [triangle, hash] of [
      [0, 0],
      [1, 0x514e28b7],
    ] as const) {
      const y = height / 2 + (triangle === 0 ? -12 : 12);
      const pixel = y * width + width / 2;
      expect(after.ids[2 * pixel]).toBeGreaterThan(0);
      expect(after.ids[2 * pixel + 1]).toBe(triangle);
      for (let channel = 0; channel < 3; channel++) {
        const byte = (hash >>> (8 * channel)) & 255;
        const expected = Math.round(0.2 * 255 + 0.8 * byte);
        const actual = after.rgba[4 * pixel + channel] ?? -1;
        expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
      }
    }
  } finally {
    host.dispose();
    kernel.dispose();
  }
});

function createHouseScene() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const width = 320,
    height = 192;
  world
    .spawn(
      {
        component: Transform,
        data: {
          pos: Float32Array.of(0, 6, 0),
          quat: Float32Array.of(-Math.sin(0.125), 0, 0, Math.cos(0.125)),
        },
      },
      {
        component: Camera,
        data: perspective({ fov: Math.PI / 3, aspect: width / height, near: 0.1, far: 100 }),
      },
    )
    .unwrap();
  const mesh = createTwoToneGabledHouseMesh({ gridSegments: 16 });
  const { asset, bytes } = buildClusterLod(mesh, {
    maxClusterTriangles: 64,
    minClusterTriangles: 48,
    minGroupClusters: 4,
    maxGroupClusters: 8,
  }).unwrap();
  const geometry = assets.create({ ...mesh, clusterLod: bytes }).unwrap();
  const materials = [0.25, 0.75].map((g) =>
    assets.create(Materials.standard({ baseColor: [1, g, 1, 1] })).unwrap(),
  );
  return { assets, world, width, height, mesh, asset, geometry, materials };
}

it('tracks emitted triangles across material slices and traversal modes', async () => {
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  try {
    const { world, width, height, asset, geometry, materials } = createHouseScene();
    const spawn = (x: number) =>
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(x, 0, -15) } },
          { component: MeshFilter, data: { assetHandle: geometry } },
          { component: MeshRenderer, data: { materials } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
    const left = spawn(-4);
    const right = spawn(4);
    host.setViewportOutputMode('visibility-triangles');
    const read = async (
      id: Parameters<NonNullable<typeof kernel.assets.readBuffer>>[0],
      words: number,
    ) => {
      const b = await kernel.assets.readBuffer?.(id, words * 4);
      if (!b) throw Error('Missing cluster buffer readback');
      return new Uint32Array(b.buffer, b.byteOffset, words);
    };
    let ticket = 0;
    const capture = async (gpuTraversalMode: 'flat' | 'hierarchy-frustum') => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const colorTicket = ++ticket;
      host
        .renderWorld(world, {
          width,
          height,
          renderPath: 'deferred',
          compactGbuffer: true,
          visibilityBuffer: true,
          clusterLod: { enabled: true, gpuTraversalMode },
          deltaSeconds: 1 / 60,
          elapsedSeconds: 1 / 60,
          readbackTicketId: colorTicket,
          visibilityHitReadbackTicketId: ++ticket,
        })
        .unwrap();
      const rgba = (await host.readbackTicket(colorTicket)).unwrap().pixels;
      const raw = (await host.readbackTicket(ticket)).unwrap().pixels;
      return { rgba, raw };
    };
    for (const gpuTraversalMode of ['flat', 'hierarchy-frustum'] as const) {
      const { rgba, raw } = await capture(gpuTraversalMode);
      const hits = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
      const gpu = await host.renderer.readClusterLodGpuCounters();
      expect(gpu?.fallbackInstances).toBe(0);
      const draws = host.renderer.getClusterLodMainDraws();
      expect(draws).toHaveLength(4);
      const buffers = host.renderer.getVisibilityBufferInspectionBuffers();
      if (!buffers) throw Error('Missing visibility draw rows');
      const rows = await read(buffers.drawRowsBuffer, buffers.drawRowCount * 4);
      let nonZeroStart = 0;
      for (const [row, draw] of draws.entries()) {
        expect(rows[row * 4 + 2]).toBe(draw.sceneRow);
        expect(rows[row * 4 + 3]).toBe(draw.materialId);
        const instance = gpu?.views[0]?.batches
          .find((b) => b.batchKey === draw.batchKey)
          ?.instances?.find((i) => i.selectedFirstIndex === draw.selectedFirstIndex);
        if (!instance || !draw.debugTriMetaBuffer) throw Error('Missing selected cluster slot');
        const ids = await read(
          draw.debugTriMetaBuffer,
          3 * (draw.debugTriOffset + instance.selectedTriangles),
        );
        const indices = await read(
          draw.selectedIndexBuffer,
          draw.selectedFirstIndex + instance.selectedIndexCount,
        );
        const seen = new Set<number>();
        // Output primitive numbers are only addresses within this draw. Verify
        // the complete source triple, including material spans starting after zero.
        for (let p = 0; p < hits.length; p += 2) {
          if (hits[p] !== row + 1) continue;
          const t = hits[p + 1] ?? instance.selectedTriangles;
          if (t >= instance.selectedTriangles) throw Error('Hit outside selected draw');
          if (seen.has(t)) continue;
          seen.add(t);
          const base = 3 * (draw.debugTriOffset + t);
          const cid = (ids[base] ?? 0) - 1;
          const local = (ids[base + 1] ?? 0xffffffff) >>> 16;
          const cluster = asset.clusters[cid];
          if (!cluster) throw Error('Unknown source cluster');
          const range = asset.clusterMaterialRanges[cid]?.find(
            (r) => r.materialIndex === draw.materialSlot,
          );
          if (
            !range ||
            local < range.firstTriangle ||
            local >= range.firstTriangle + range.triangleCount
          )
            throw Error('Wrong cluster material interval');
          if (range.firstTriangle > 0) nonZeroStart++;
          const source = cluster.firstIndex + local * 3;
          const emitted = draw.selectedFirstIndex + t * 3;
          expect(indices.subarray(emitted, emitted + 3)).toEqual(
            asset.indices.subarray(source, source + 3),
          );
        }
        expect(seen.size).toBeGreaterThan(0);
      }
      expect(nonZeroStart).toBeGreaterThan(0);
      // Rotation changes depth shading. Compare display bytes only after
      // restoring the pose and re-admitting the other shared-mesh instance.
      world.set(left, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
      const isolated = await capture(gpuTraversalMode);
      expect(host.renderer.getClusterLodMainDraws()).toHaveLength(2);
      expect(isolated.rgba.some((v, i) => v !== rgba[i])).toBe(true);
      world
        .set(right, Transform, {
          quat: Float32Array.of(0, Math.sin(0.35), 0, Math.cos(0.35)),
        })
        .unwrap();
      const moved = await capture(gpuTraversalMode);
      expect(host.renderer.getClusterLodMainDraws()).toHaveLength(2);
      expect(moved.rgba.some((v, i) => v !== isolated.rgba[i])).toBe(true);
      world.set(right, Transform, { quat: Float32Array.of(0, 0, 0, 1) }).unwrap();
      const returned = await capture(gpuTraversalMode);
      expect(returned.rgba.every((v, i) => v === isolated.rgba[i])).toBe(true);
      world.set(left, Visibility, { state: VisibilityStateValue.visible }).unwrap();
      const restored = await capture(gpuTraversalMode);
      expect(host.renderer.getClusterLodMainDraws()).toHaveLength(4);
      expect(restored.rgba.every((v, i) => v === rgba[i])).toBe(true);
    }
  } finally {
    host.dispose();
    kernel.dispose();
  }
}, 60000);

it('does not project hidden cluster IDs onto a nearer ordinary visibility winner', async () => {
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  try {
    const { assets, world, width, height, mesh, geometry, materials } = createHouseScene();
    const spawn = (assetHandle: typeof geometry, z: number) =>
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, 0, z) } },
          { component: MeshFilter, data: { assetHandle } },
          { component: MeshRenderer, data: { materials } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

    spawn(geometry, -15);
    const ordinary = spawn(assets.create(mesh).unwrap(), -14);
    host.setViewportOutputMode('cluster-lod-clusters');
    let ticket = 0;
    const sample = async (z: number) => {
      world.set(ordinary, Transform, { pos: Float32Array.of(0, 0, z) }).unwrap();
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const colorTicket = ++ticket;
      host
        .renderWorld(world, {
          width,
          height,
          renderPath: 'deferred',
          compactGbuffer: true,
          visibilityBuffer: true,
          clusterLod: { enabled: true, gpuTraversalMode: 'hierarchy-frustum' },
          deltaSeconds: 1 / 60,
          elapsedSeconds: 1 / 60,
          readbackTicketId: colorTicket,
          visibilityHitReadbackTicketId: ++ticket,
        })
        .unwrap();
      const rgba = (await host.readbackTicket(colorTicket)).unwrap().pixels;
      const raw = (await host.readbackTicket(ticket)).unwrap().pixels;
      const center = (height / 2) * width + width / 2;
      const hit = new DataView(raw.buffer, raw.byteOffset).getUint32(center * 8, true);
      expect(hit).toBeGreaterThan(0);
      const b = host.renderer.getVisibilityBufferInspectionBuffers();
      if (!b) throw Error('Missing visibility rows');
      const rows = await kernel.assets.readBuffer?.(b.drawRowsBuffer, b.drawRowCount * 16);
      if (!rows) throw Error('Missing draw rows');
      const sceneRow = new DataView(rows.buffer, rows.byteOffset).getUint32(
        (hit - 1) * 16 + 8,
        true,
      );
      const draws = host.renderer.getClusterLodMainDraws();
      expect(draws).toHaveLength(2);
      const selected = draws.some((d) => d.sceneRow === sceneRow);
      return { selected, rgb: Array.from(rgba.subarray(center * 4, center * 4 + 3)) };
    };
    // The same facade stays in front at both distances. The second separation
    // is small enough for the independent depth-biased debug pass to leak.
    const front = await sample(-14);
    const near = await sample(-14.999);
    const behind = await sample(-15.001);
    expect(front.selected).toBe(false);
    expect(near).toEqual(front);
    expect(behind.selected).toBe(true);
    expect(behind.rgb).not.toEqual(front.rgb);
  } finally {
    host.dispose();
    kernel.dispose();
  }
}, 60000);
