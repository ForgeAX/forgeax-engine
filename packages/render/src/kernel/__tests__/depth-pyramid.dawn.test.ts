// Depth pyramid acceptance on a real device: every level is read back and compared with a
// farthest-depth reduction computed here from the level before it.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { depthPyramidLevelSizes } from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { Materials } from '../../materials';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

async function createScene() {
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  world
    .spawn({
      component: DirectionalLight,
      data: { direction: new Float32Array([-0.3, -0.75, -0.5]), intensity: 2 },
    })
    .unwrap();
  const box = createBoxGeometry(1, 1, 1).unwrap();
  const mesh = assets.create(box).unwrap();
  const material = assets
    .create(Materials.standard({ baseColor: [0.5, 0.5, 0.5, 1], roughness: 1, metallic: 0 }))
    .unwrap();
  host.registerMesh({ key: Number(mesh), vertices: box.vertices, indices: box.indices }).unwrap();
  host
    .registerMaterial({
      key: Number(material),
      baseColor: [0.5, 0.5, 0.5, 1],
      roughness: 1,
      metallic: 0,
    })
    .unwrap();
  // Boxes at different depths, with sky between them: near, middle, far and background texels.
  for (const [x, y, z, size] of [
    [-1.5, 0.2, -3, 1],
    [0.4, -0.3, -7, 2],
    [2.5, 1, -14, 3],
  ] as const) {
    world
      .spawn(
        {
          component: Transform,
          data: { pos: new Float32Array([x, y, z]), scale: new Float32Array([size, size, size]) },
        },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap();
  }
  const eye: [number, number, number] = [0, 0.5, 3];
  world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array(eye),
          quat: quat.fromLookAt(quat.create(), eye, [0, 0, -6], [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: { ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }) },
      },
    )
    .unwrap();
  const pyramid = host.enableDepthPyramid().unwrap();
  let ticket = 9600;
  /** Renders a frame of the given size and returns every level's texels. */
  const levels = async (width: number, height: number): Promise<Float32Array[]> => {
    // The textures exist once a frame of this size was built; read them in the next one.
    host.renderWorld(world, { width, height, readbackTicketId: ++ticket }).unwrap();
    (await host.readbackTicket(ticket)).unwrap();
    const built = pyramid.inspect();
    const first = ++ticket;
    const extra = built.levels.map((_, mipLevel) => ({
      textureId: built.texture as NonNullable<typeof built.texture>,
      ticketId: ++ticket,
      format: 'r32float' as const,
      mipLevel,
    }));
    host
      .renderWorld(world, { width, height, readbackTicketId: first, extraReadbacks: extra })
      .unwrap();
    (await host.readbackTicket(first)).unwrap();
    const out: Float32Array[] = [];
    for (const entry of extra) {
      const pixels = (await host.readbackTicket(entry.ticketId)).unwrap().pixels;
      out.push(new Float32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4).slice());
    }
    return out;
  };
  return {
    pyramid,
    levels,
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

/** Farthest value of the source texels each target texel covers, as the shader defines them. */
function reduce(
  source: Float32Array,
  [sw, sh]: readonly [number, number],
  [tw, th]: readonly [number, number],
): Float32Array {
  const out = new Float32Array(tw * th);
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      const x0 = Math.floor((x * sw) / tw);
      const y0 = Math.floor((y * sh) / th);
      const x1 = Math.max(x0, Math.min(Math.floor(((x + 1) * sw + tw - 1) / tw), sw) - 1);
      const y1 = Math.max(y0, Math.min(Math.floor(((y + 1) * sh + th - 1) / th), sh) - 1);
      let farthest = 1;
      for (let sy = y0; sy <= y1; sy++)
        for (let sx = x0; sx <= x1; sx++)
          farthest = Math.min(farthest, source[sy * sw + sx] as number);
      out[y * tw + x] = farthest;
    }
  }
  return out;
}

describe('depth pyramid [dawn]', () => {
  it('holds the farthest depth of every covered texel at each level, for an odd size', async () => {
    const scene = await createScene();
    try {
      // 90 x 54 halves to 45 x 27, then down a mip chain with odd sizes.
      const sizes = depthPyramidLevelSizes(90, 54);
      expect(sizes).toEqual([
        [45, 27],
        [22, 13],
        [11, 6],
        [5, 3],
      ]);
      const levels = await scene.levels(90, 54);
      expect(levels.map((level) => level.length)).toEqual(sizes.map(([w, h]) => w * h));
      const finest = levels[0] as Float32Array;
      // Background is the far plane (0 under Reverse-Z); with a 0.1 m near plane a box 6 m away is near 0.017.
      const sorted = Array.from(finest).sort((a, b) => a - b);
      expect(sorted[0]).toBe(0);
      expect(sorted.at(-1)).toBeGreaterThan(0.01);
      expect(new Set(Array.from(finest).map((value) => value.toFixed(3))).size).toBeGreaterThan(3);
      for (let index = 1; index < levels.length; index++) {
        const expected = reduce(
          levels[index - 1] as Float32Array,
          sizes[index - 1] as readonly [number, number],
          sizes[index] as readonly [number, number],
        );
        expect(Array.from(levels[index] as Float32Array), `level ${index}`).toEqual(
          Array.from(expected),
        );
      }
      const inspection = scene.pyramid.inspect();
      expect(inspection.bytes).toBe(sizes.reduce((sum, [w, h]) => sum + w * h * 4, 0));
      expect(inspection.viewProj).toBeDefined();
    } finally {
      scene.dispose();
    }
  });

  it('replaces its textures when the view size changes and frees them when retired', async () => {
    const scene = await createScene();
    try {
      await scene.levels(64, 64);
      const before = scene.pyramid.inspect();
      expect(before.levels.map((level) => [level.width, level.height])).toEqual([
        [32, 32],
        [16, 16],
        [8, 8],
      ]);
      const resized = await scene.levels(48, 32);
      const after = scene.pyramid.inspect();
      expect(after.resizes).toBe(1);
      expect(after.levels.map((level) => [level.width, level.height])).toEqual([
        [24, 16],
        [12, 8],
        [6, 4],
      ]);
      expect(resized).toHaveLength(3);
      expect(after.bytes).toBe((24 * 16 + 12 * 8 + 6 * 4) * 4);
      scene.pyramid.retire();
      expect(scene.pyramid.inspect()).toMatchObject({ levels: [], bytes: 0 });
      // The next frame builds a new one.
      expect(await scene.levels(48, 32)).toHaveLength(3);
    } finally {
      scene.dispose();
    }
  });
});
