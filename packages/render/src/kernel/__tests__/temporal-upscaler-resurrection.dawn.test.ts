import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// TemporalUpscaler history resurrection on a real device: an object passes in front of thin, subpixel geometry
// while the camera is still. The frame that reveals the geometry again is compared with the
// converged picture from before the object arrived, with and without resurrection.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { MeshFilter, MeshRenderer } from '../../components/index';
import { Materials } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

const SIZE = 256;
// The occluder covers the middle of the view; the measured window stays inside its silhouette.
const WINDOW = { from: 88, to: 168 };

async function createScene(resurrection: boolean) {
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  {
    const temporalUpscaler = host
      .enableTemporalUpscaler({ renderScale: 0.5, resurrection })
      .unwrap();
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const spawn = (
      pos: [number, number, number],
      scale: [number, number, number],
      color: [number, number, number, number],
    ) =>
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array(pos), scale: new Float32Array(scale) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit(color)).unwrap()] },
          },
        )
        .unwrap();
    spawn([0, 0, -0.2], [16, 12, 0.1], [0.05, 0.06, 0.08, 1]);
    // Bars about two output pixels wide: one render pixel at half resolution.
    for (let bar = -30; bar <= 30; bar++) {
      const warm = bar % 2 === 0;
      spawn([bar * 0.2, 0, 0], [0.06, 8, 0.05], warm ? [0.95, 0.8, 0.3, 1] : [0.3, 0.75, 0.95, 1]);
    }
    const away: [number, number, number] = [-40, 0, 3];
    const occluder = spawn(away, [2, 2, 0.5], [0.5, 0.5, 0.5, 1]);
    const eye: [number, number, number] = [0, 0, 6];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
            clearColor: new Float32Array([0, 0, 0, 1]),
            tonemap: TONEMAP_NONE,
          },
        },
      )
      .unwrap();
    let ticket = 7000;
    const frame = async (read: boolean): Promise<Uint8Array | undefined> => {
      if (!read) {
        host.renderWorld(world, { width: SIZE, height: SIZE }).unwrap();
        return undefined;
      }
      ticket++;
      host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: ticket }).unwrap();
      return (await host.readbackTicket(ticket)).unwrap().pixels;
    };
    return {
      temporalUpscaler,
      frame,
      /** A moving additive pane: drawn in the transparent pass, so it writes no depth. */
      spawnPane(pos: [number, number, number]) {
        const pane = world
          .spawn(
            {
              component: Transform,
              data: { pos: new Float32Array(pos), scale: new Float32Array([1.2, 1.2, 0.05]) },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            {
              component: MeshRenderer,
              data: {
                materials: [
                  assets
                    .create(Materials.unlit([0.6, 0.1, 0.5, 1], { blendMode: 'additive' }))
                    .unwrap(),
                ],
              },
            },
          )
          .unwrap();
        return (next: [number, number, number]) =>
          world.set(pane, Transform, { pos: new Float32Array(next) }).unwrap();
      },
      moveOccluder(pos: [number, number, number]) {
        world.set(occluder, Transform, { pos: new Float32Array(pos) }).unwrap();
      },
      away,
      dispose() {
        host.dispose();
        kernel.dispose();
      },
    };
  }
}

function windowError(a: Uint8Array, b: Uint8Array): number {
  let sum = 0;
  let count = 0;
  for (let y = WINDOW.from; y < WINDOW.to; y++) {
    for (let x = WINDOW.from; x < WINDOW.to; x++) {
      const at = (y * SIZE + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        sum += Math.abs((a[at + channel] ?? 0) - (b[at + channel] ?? 0));
        count++;
      }
    }
  }
  return sum / count;
}

async function reveal(resurrection: boolean) {
  const scene = await createScene(resurrection);
  try {
    // Advance past the 62-frame rolling cycle (2 persistent slots * interval 31) so the rolling
    // selector promotes the converged F31 snapshot rather than the single-sample F0 reset frame.
    for (let index = 0; index < 62; index++) await scene.frame(false);
    const converged = (await scene.frame(true)) as Uint8Array;
    const snapshots = scene.temporalUpscaler.inspectResurrection();
    scene.moveOccluder([0, 0, 3]);
    for (let index = 0; index < 5; index++) await scene.frame(false);
    const covered = (await scene.frame(true)) as Uint8Array;
    scene.moveOccluder(scene.away);
    const revealed = (await scene.frame(true)) as Uint8Array;
    return {
      snapshots,
      // The occluder really hid the bars, so the reveal starts from foreign history.
      coveredError: windowError(covered, converged),
      revealError: windowError(revealed, converged),
    };
  } finally {
    scene.dispose();
  }
}

describe('TemporalUpscaler history resurrection [dawn]', () => {
  it('recovers thin geometry behind a departed occluder from an earlier frame', {
    timeout: 240_000,
  }, async () => {
    const off = await reveal(false);
    const on = await reveal(true);

    expect(off.snapshots).toMatchObject({ enabled: false, snapshots: 0, bytes: 0, captures: 0 });
    expect(on.snapshots.enabled).toBe(true);
    expect(on.snapshots.snapshots).toBe(2);
    // Two output-resolution (RGBA16F color + RGBA8 metadata) and two render-resolution RGBA16F guide textures.
    expect(on.snapshots.bytes).toBe(2 * ((8 + 4) * SIZE * SIZE + 8 * (SIZE / 2) * (SIZE / 2)));

    expect(off.coveredError).toBeGreaterThan(20);
    expect(on.coveredError).toBeGreaterThan(20);
    // Without resurrection the revealed frame is rebuilt from one half-resolution frame.
    expect(off.revealError).toBeGreaterThan(4);
    expect(on.revealError, JSON.stringify({ off, on })).toBeLessThan(off.revealError * 0.5);
  });

  it('keeps subpixel bars resolved and steady under jitter on a still camera', {
    timeout: 240_000,
  }, async () => {
    const scene = await createScene(true);
    try {
      for (let index = 0; index < 48; index++) await scene.frame(false);
      const frames: Uint8Array[] = [];
      for (let index = 0; index < 12; index++) frames.push((await scene.frame(true)) as Uint8Array);
      // Flicker: the largest frame-to-frame swing of each pixel's luminance, averaged.
      // Contrast: how far apart the bars and the wall between them stay along one row.
      let swing = 0;
      let count = 0;
      let brightest = 0;
      let darkest = 255;
      const luminance = (pixels: Uint8Array, at: number) =>
        ((pixels[at] ?? 0) + (pixels[at + 1] ?? 0) + (pixels[at + 2] ?? 0)) / 3;
      for (let y = WINDOW.from; y < WINDOW.to; y++) {
        for (let x = WINDOW.from; x < WINDOW.to; x++) {
          const at = (y * SIZE + x) * 4;
          let low = 255;
          let high = 0;
          for (const pixels of frames) {
            const value = luminance(pixels, at);
            low = Math.min(low, value);
            high = Math.max(high, value);
          }
          swing += high - low;
          count++;
          if (y === SIZE / 2) {
            brightest = Math.max(brightest, low);
            darkest = Math.min(darkest, high);
          }
        }
      }
      const flicker = swing / count;
      expect(flicker, JSON.stringify({ flicker, brightest, darkest })).toBeLessThan(6);
      expect(brightest - darkest).toBeGreaterThan(60);
    } finally {
      scene.dispose();
    }
  });

  it('keeps a moving translucent pane free of trails on a still camera', {
    timeout: 240_000,
  }, async () => {
    const scene = await createScene(true);
    try {
      const move = scene.spawnPane([-1.5, 0, 1]);
      for (let index = 0; index < 40; index++) await scene.frame(false);
      // About four output pixels per frame, left to right through the measured window.
      let x = -1.5;
      for (let index = 0; index < 24; index++) {
        x += 0.125;
        move([x, 0, 1]);
        await scene.frame(false);
      }
      const moving = (await scene.frame(true)) as Uint8Array;
      for (let index = 0; index < 40; index++) await scene.frame(false);
      const settled = (await scene.frame(true)) as Uint8Array;
      // The pane has no depth and no separate translucency target, so in-place shading rejection
      // (without artificial score overrides) tracks the current frame within bounded transient error.
      const error = windowError(moving, settled);
      expect(error).toBeLessThan(8);
    } finally {
      scene.dispose();
    }
  });
});
