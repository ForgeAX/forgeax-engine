// WaterInfo captures on a real device: triangle streams built with the source side's own
// projection are rasterised and read back, and every texel is compared with the authored scene.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { Camera, perspective } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import {
  MAX_WATER_INFO_CAPTURES,
  WATER_INFO_DILATION_OFFSET_M,
  WATER_INFO_KERNEL_FEATURE,
  type WaterInfoCapture,
  type WaterInfoCaptureContext,
} from '../water-info-kernel-feature';
import { waterInfoRasterProjection } from '../water-info-sync';
import { createWaterKernelHost } from './water-host.fixture';

const SIZE = 64;
const EXTENT_M = 32;
const CAPTURE_Z = 20;
const FLOW: readonly [number, number] = [1.5, -0.5];

function halfToFloat(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

function context(patch: Partial<WaterInfoCaptureContext> = {}): WaterInfoCaptureContext {
  return {
    centerXZ: [0, 0],
    extentXZ: [EXTENT_M, EXTENT_M],
    widthPx: SIZE,
    heightPx: SIZE,
    format: 'rgba32f',
    waterYMinM: 0,
    waterYMaxM: 4,
    groundYMinM: -4,
    blurRadius: 1,
    sourceDigest: 'scene-1',
    ...patch,
  };
}

/** Ground rising along +X from -3 m to 3 m; a 16 m pool at 2 m with a 4 m step at 3 m; a 20 m dilation band. */
function capture(
  key: string,
  patch: Partial<WaterInfoCaptureContext> = {},
  group = key,
): WaterInfoCapture {
  const ctx = context(patch);
  const project = waterInfoRasterProjection(ctx, CAPTURE_Z);
  const quad = (
    out: number[],
    x0: number,
    x1: number,
    z0: number,
    z1: number,
    y: (x: number) => number,
    flow: readonly [number, number] = [0, 0],
  ) => {
    const corner = (x: number, z: number) => project(out, [x, y(x), z], flow[0], flow[1]);
    corner(x0, z0);
    corner(x1, z0);
    corner(x0, z1);
    corner(x1, z0);
    corner(x1, z1);
    corner(x0, z1);
  };
  const ground: number[] = [];
  quad(ground, -16, 16, -16, 16, (x) => (3 * x) / 16);
  const water: number[] = [];
  // The step is drawn first: the pool under it must not overwrite it.
  quad(water, 0, 4, 0, 4, () => 3, FLOW);
  quad(water, -8, 8, -8, 8, () => 2, FLOW);
  const dilation: number[] = [];
  quad(dilation, -10, 10, -10, 10, () => 2);
  return {
    key,
    group,
    context: ctx,
    captureZM: CAPTURE_Z,
    groundVertices: new Float32Array(ground),
    waterVertices: new Float32Array(water),
    dilationVertices: new Float32Array(dilation),
  };
}

/** The authored scene at a texel centre, encoded as the texture encodes it. */
function expected(px: number, py: number): [number, number, number, number] {
  const x = -EXTENT_M / 2 + ((px + 0.5) / SIZE) * EXTENT_M;
  const z = -EXTENT_M / 2 + ((py + 0.5) / SIZE) * EXTENT_M;
  const inside = (half: number) => Math.abs(x) < half && Math.abs(z) < half;
  const step = x > 0 && x < 4 && z > 0 && z < 4;
  const pool = inside(8);
  const height = step
    ? 3 / 4
    : pool
      ? 2 / 4
      : inside(10)
        ? (2 - WATER_INFO_DILATION_OFFSET_M) / 4
        : 0;
  return [
    pool ? FLOW[0] / 20.48 + 0.5 : 0.5,
    pool ? FLOW[1] / 20.48 + 0.5 : 0.5,
    height,
    ((3 * x) / 16 + 4) / 8,
  ];
}

async function createScene() {
  const kernel = await createOwnedHeadlessKernel();
  const host = createWaterKernelHost(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const world = new World({ assets: new AssetRegistry() });
  const eye: [number, number, number] = [0, 2, 5];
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
        data: { ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }) },
      },
    )
    .unwrap();
  const info = host.waterSystems.enableInfo().unwrap();
  host.setFeatureEnabled(WATER_INFO_KERNEL_FEATURE, true);
  let ticket = 9300;
  return {
    info,
    frame(captures: readonly WaterInfoCapture[]) {
      const admitted = info.set(captures);
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      return admitted;
    },
    /** Renders one more frame with the same captures and reads a published texture back. */
    async read(captures: readonly WaterInfoCapture[], key: string): Promise<Float32Array> {
      info.set(captures);
      const published = info.published(key);
      if (published === undefined) throw Error(`capture ${key} is not published`);
      const float32 = published.context.format === 'rgba32f';
      const id = ++ticket;
      host
        .renderWorld(world, {
          width: 32,
          height: 32,
          extraReadbacks: [
            {
              textureId: published.texture,
              ticketId: id,
              format: float32 ? 'rgba32float' : 'rgba16float',
            },
          ],
        })
        .unwrap();
      const pixels = (await host.readbackTicket(id)).unwrap().pixels;
      return float32
        ? new Float32Array(
            pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + pixels.byteLength),
          )
        : Float32Array.from(
            new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >> 1),
            halfToFloat,
          );
    },
    /** The bed texture of a published capture: depth at two ranges and the ground flag. */
    async readBed(captures: readonly WaterInfoCapture[], key: string) {
      info.set(captures);
      const published = info.published(key);
      if (published === undefined) throw Error(`capture ${key} is not published`);
      const id = ++ticket;
      host
        .renderWorld(world, {
          width: 32,
          height: 32,
          extraReadbacks: [
            { textureId: published.bed.texture, ticketId: id, format: 'rgba16float' },
          ],
        })
        .unwrap();
      const pixels = (await host.readbackTicket(id)).unwrap().pixels;
      return {
        bed: published.bed,
        texels: Float32Array.from(
          new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >> 1),
          halfToFloat,
        ),
      };
    },
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

function worstError(texels: Float32Array): [number, number, number, number] {
  const worst: [number, number, number, number] = [0, 0, 0, 0];
  for (let py = 0; py < SIZE; py++)
    for (let px = 0; px < SIZE; px++) {
      const want = expected(px, py);
      for (let channel = 0; channel < 4; channel++)
        worst[channel] = Math.max(
          worst[channel] ?? 0,
          Math.abs((texels[(py * SIZE + px) * 4 + channel] ?? Number.NaN) - (want[channel] ?? 0)),
        );
    }
  return worst;
}

describe('water info captures [dawn]', () => {
  it('encodes ground, water, dilation and flow of the authored scene at every texel', async () => {
    const scene = await createScene();
    try {
      const captures = [capture('zone:view')];
      expect(scene.info.published('zone:view')).toBeUndefined();
      expect(scene.frame(captures)).toEqual({ accepted: ['zone:view'], refused: [] });
      expect(scene.info.inspect()).toMatchObject({ captures: 1, pending: 0, rasterised: 1 });

      const texels = await scene.read(captures, 'zone:view');
      const worst = worstError(texels);
      expect(Math.max(...worst), JSON.stringify(worst)).toBeLessThan(1e-5);
      // The bed of the same capture: depth below the highest water level, where ground was drawn.
      const { bed, texels: bedTexels } = await scene.readBed(captures, 'zone:view');
      expect(bed).toMatchObject({
        minX: -EXTENT_M / 2,
        minZ: -EXTENT_M / 2,
        invSpanX: 1 / EXTENT_M,
        invSpanZ: 1 / EXTENT_M,
        levelY: 4,
      });
      let bedWorst = 0;
      for (let py = 0; py < SIZE; py++)
        for (let px = 0; px < SIZE; px++) {
          const x = -EXTENT_M / 2 + ((px + 0.5) / SIZE) * EXTENT_M;
          const depth = 4 - (3 * x) / 16;
          const at = (py * SIZE + px) * 4;
          bedWorst = Math.max(
            bedWorst,
            Math.abs((bedTexels[at] ?? 0) - (depth + 4) / 64),
            Math.abs((bedTexels[at + 1] ?? 0) - Math.min(1, (depth + 1) / 6)),
            Math.abs((bedTexels[at + 2] ?? 0) - 1),
          );
        }
      // One half-float step at these values is about 1.2e-4.
      expect(bedWorst).toBeLessThan(5e-4);
      // An unchanged capture is not rasterised again, however many frames pass.
      for (let index = 0; index < 4; index++) scene.frame(captures);
      expect(scene.info.inspect().rasterised).toBe(1);

      // A new digest is a new picture: the pool is drained and the step with it.
      const drained = capture('zone:view', { sourceDigest: 'scene-2' });
      const dry = { ...drained, waterVertices: new Float32Array(0) };
      scene.frame([dry]);
      expect(scene.info.inspect().rasterised).toBe(2);
      const after = await scene.read([dry], 'zone:view');
      const centre = ((SIZE / 2) * SIZE + SIZE / 2) * 4;
      expect(after[centre]).toBeCloseTo(0.5, 6);
      expect(after[centre + 2]).toBeCloseTo((2 - WATER_INFO_DILATION_OFFSET_M) / 4, 5);
      // Without a ground stream the bed says so at every texel.
      const bare = {
        ...capture('zone:view', { sourceDigest: 'scene-3' }),
        groundVertices: new Float32Array(0),
      };
      scene.frame([bare]);
      const noGround = (await scene.readBed([bare], 'zone:view')).texels;
      expect(noGround.filter((_, at) => at % 4 === 2).every((flag) => flag === 0)).toBe(true);
      // Ground lying exactly at the capture's lowest level is still ground.
      const floorContext = context({ sourceDigest: 'scene-4' });
      const project = waterInfoRasterProjection(floorContext, CAPTURE_Z);
      const floor: number[] = [];
      for (const [x, z] of [
        [-16, -16],
        [16, -16],
        [-16, 16],
        [16, -16],
        [16, 16],
        [-16, 16],
      ] as const)
        project(floor, [x, floorContext.groundYMinM, z]);
      const flat = { ...bare, context: floorContext, groundVertices: new Float32Array(floor) };
      scene.frame([flat]);
      const floorBed = (await scene.readBed([flat], 'zone:view')).texels;
      expect(floorBed.filter((_, at) => at % 4 === 2).every((flag) => flag === 1)).toBe(true);
      expect(floorBed[0]).toBeCloseTo((4 - floorContext.groundYMinM + 4) / 64, 3);

      // The half-float format carries the same picture within its precision.
      const half = [capture('zone:half', { format: 'rgba16f' })];
      scene.frame(half);
      const halfWorst = worstError(await scene.read(half, 'zone:half'));
      expect(Math.max(...halfWorst), JSON.stringify(halfWorst)).toBeLessThan(5e-4);
      expect(scene.info.published('zone:view')).toBeUndefined();

      scene.frame([]);
      expect(scene.info.inspect()).toMatchObject({ captures: 0, pending: 0, bytes: 0 });
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('rasterises every changed group in one frame, refuses what it cannot hold and frees what leaves', async () => {
    const scene = await createScene();
    try {
      const many = Array.from({ length: MAX_WATER_INFO_CAPTURES + 1 }, (_, index) =>
        capture(`zone-${index}`),
      );
      const admitted = scene.frame(many);
      expect(admitted.accepted).toHaveLength(MAX_WATER_INFO_CAPTURES);
      expect(admitted.refused).toEqual([
        { key: `zone-${MAX_WATER_INFO_CAPTURES}`, reason: 'capture-capacity' },
      ]);
      expect(scene.info.inspect()).toMatchObject({
        captures: MAX_WATER_INFO_CAPTURES,
        pending: 0,
        rasterised: MAX_WATER_INFO_CAPTURES,
      });
      // The last one to be rasterised holds the same picture as the first.
      const last = `zone-${MAX_WATER_INFO_CAPTURES - 1}`;
      const worst = worstError(await scene.read(many, last));
      expect(Math.max(...worst), JSON.stringify(worst)).toBeLessThan(1e-5);

      // Published and bed textures, a work set per pass set and the vertex buffer.
      const texels = SIZE * SIZE;
      expect(scene.info.inspect().bytes).toBe(
        MAX_WATER_INFO_CAPTURES * texels * (16 + 8 + 3 * 16 + 4) + 64 * 1024,
      );
      // A freed slot is given to the capture that was refused.
      const rest = many.slice(1);
      expect(scene.frame(rest).refused).toEqual([]);
      expect(scene.info.published('zone-0')).toBeUndefined();

      // Captures of one group are rasterised together, in the frame that follows the change.
      const pair = [capture('a', {}, 'target'), capture('b', {}, 'target')];
      scene.frame([]);
      const before = scene.info.inspect().rasterised;
      scene.info.set(pair);
      expect(scene.info.frameWork()).toEqual({
        groups: ['target'],
        captures: [
          { key: 'a', group: 'target', groundDraws: 1, waterDraws: 1, dilationDraws: 1 },
          { key: 'b', group: 'target', groundDraws: 1, waterDraws: 1, dilationDraws: 1 },
        ],
      });
      scene.frame(pair);
      expect(scene.info.inspect()).toMatchObject({ pending: 0, rasterised: before + 2 });
      // Nothing is left to do for the next frame.
      scene.info.set(pair);
      expect(scene.info.frameWork()).toBeUndefined();
      for (const key of ['a', 'b']) {
        const pairWorst = worstError(await scene.read(pair, key));
        expect(Math.max(...pairWorst), `${key} ${JSON.stringify(pairWorst)}`).toBeLessThan(1e-5);
      }
      // One capture of the group changes: both are rasterised again.
      const changed = [
        capture('a', { sourceDigest: 'scene-2' }, 'target'),
        pair[1] as WaterInfoCapture,
      ];
      scene.frame(changed);
      expect(scene.info.inspect().rasterised).toBe(before + 4);
      // A member whose size differs from its group is refused.
      expect(
        scene.frame([pair[0] as WaterInfoCapture, capture('c', { widthPx: 32 }, 'target')]).refused,
      ).toEqual([{ key: 'c', reason: 'group-mismatch' }]);

      expect(scene.frame([capture('odd', { widthPx: 0 })]).refused).toEqual([
        { key: 'odd', reason: 'size-unsupported' },
      ]);
      expect(scene.info.inspect()).toMatchObject({ captures: 0, bytes: 0 });
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('runs 2-MRT raster fallback merge cleanly when supportsCompute is false', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const host = createWaterKernelHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const world = new World({ assets: new AssetRegistry() });
    const eye: [number, number, number] = [0, 2, 5];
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
          data: { ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }) },
        },
      )
      .unwrap();
    const info = host.waterSystems.enableInfo({ supportsCompute: false }).unwrap();
    host.setFeatureEnabled(WATER_INFO_KERNEL_FEATURE, true);
    try {
      expect(info.mode).toBe('raster');
      const items = [capture('zone:raster', { format: 'rgba16f' })];
      expect(info.set(items).refused).toEqual([]);
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      expect(info.published('zone:raster')).toBeDefined();
      expect(info.inspect()).toMatchObject({
        mode: 'raster',
        captures: 1,
        pending: 0,
        rasterised: 1,
      });
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 120_000);
});
