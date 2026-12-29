import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// WaterInfo captures on a real device: 48-byte standard triangle meshes are rasterised through
//  WaterInfoDepth / Color / Dilation + Merge + Finalize and verified texel-by-texel.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { Camera, perspective } from '@forgeax/engine-render';
import { KernelRenderHost } from '@forgeax/engine-render/kernel';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import {
  createWaterInfoKernelFeature,
  DEFAULT_WATER_INFO_DILATION_OVERWRITE_MIN_DISTANCE_M,
  DEFAULT_WATER_INFO_UNDERGROUND_DILATION_DEPTH_OFFSET_M,
  MAX_WATER_INFO_VELOCITY_BLUR_RADIUS,
  type WaterInfoCapture,
  type WaterInfoContext,
  type WaterInfoKernelFeatureOptions,
  type WaterInfoMeshDraw,
} from '../water-info-kernel-feature';

const SIZE = 64;
const EXTENT_M = 32;
const CAPTURE_Y = 20;
const FLOW: readonly [number, number] = [1.5, -0.5];
const IDENTITY_MAT4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;

function halfToFloat(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

function context(patch: Partial<WaterInfoContext> = {}): WaterInfoContext {
  return {
    centerXZ: [0, 0],
    extentXZ: [EXTENT_M, EXTENT_M],
    widthPx: SIZE,
    heightPx: SIZE,
    format: 'rgba32f',
    waterYMinM: 0,
    waterYMaxM: 4,
    groundYMinM: -4,
    captureYM: CAPTURE_Y,
    velocityBlurRadius: 1,
    undergroundDilationDepthOffsetM: DEFAULT_WATER_INFO_UNDERGROUND_DILATION_DEPTH_OFFSET_M,
    dilationOverwriteMinimumDistanceM: DEFAULT_WATER_INFO_DILATION_OVERWRITE_MIN_DISTANCE_M,
    ...patch,
  };
}

function makeQuadDraw(
  meshKey: string,
  quads: readonly {
    readonly x0: number;
    readonly x1: number;
    readonly z0: number;
    readonly z1: number;
    readonly y: (x: number) => number;
    readonly flow?: readonly [number, number];
  }[],
): WaterInfoMeshDraw {
  return {
    meshKey,
    worldMatrixM: IDENTITY_MAT4,
    packMesh: () => {
      const verts = new Float32Array(quads.length * 4 * 12);
      const indices = new Uint32Array(quads.length * 6);
      quads.forEach((q, qi) => {
        const corners: readonly [number, number][] = [
          [q.x0, q.z0],
          [q.x1, q.z0],
          [q.x0, q.z1],
          [q.x1, q.z1],
        ];
        const flow = q.flow;
        let tx = 1;
        let ty = 0;
        let tw = 1;
        if (flow !== undefined) {
          const speed = Math.hypot(flow[0], flow[1]);
          tx = Math.min(1, speed / 10.24);
          const rawAngle = Math.atan2(flow[1], flow[0]) / (2 * Math.PI);
          ty = rawAngle < 0 ? rawAngle + 1 : rawAngle;
          tw = 4.0;
        }
        corners.forEach(([cx, cz], ci) => {
          const base = (qi * 4 + ci) * 12;
          verts[base] = cx;
          verts[base + 1] = q.y(cx);
          verts[base + 2] = cz;
          verts[base + 4] = 1.0;
          verts[base + 8] = tx;
          verts[base + 9] = ty;
          verts[base + 10] = 0;
          verts[base + 11] = tw;
        });
        const v0 = qi * 4;
        indices.set([v0, v0 + 2, v0 + 1, v0 + 1, v0 + 2, v0 + 3], qi * 6);
      });
      return { vertices: verts, indices };
    },
  };
}

/** Ground rising along +X from -3 m to 3 m; a 16 m pool at 2 m with a 4 m step at 3 m; a 20 m dilation band. */
function capture(
  key: string,
  patch: Partial<WaterInfoContext> = {},
  digest = 'scene-1',
): WaterInfoCapture {
  const ctx = context(patch);
  return {
    key,
    digest,
    context: ctx,
    groundDraws: [
      makeQuadDraw(`${key}:ground:${digest}`, [
        { x0: -16, x1: 16, z0: -16, z1: 16, y: (x) => (3 * x) / 16 },
      ]),
    ],
    waterDraws: [
      makeQuadDraw(`${key}:water:${digest}`, [
        { x0: 0, x1: 4, z0: 0, z1: 4, y: () => 3, flow: FLOW },
        { x0: -8, x1: 8, z0: -8, z1: 8, y: () => 2, flow: FLOW },
      ]),
    ],
    dilationDraws: [
      makeQuadDraw(`${key}:dilation:${digest}`, [{ x0: -10, x1: 10, z0: -10, z1: 10, y: () => 2 }]),
    ],
  };
}

/** Pass 1 ( WaterInfoMerge) at a texel centre before velocity blur. */
function mergedTexel(px: number, py: number): [number, number, number, number] {
  const x = -EXTENT_M / 2 + ((px + 0.5) / SIZE) * EXTENT_M;
  const z = -EXTENT_M / 2 + ((py + 0.5) / SIZE) * EXTENT_M;
  const inside = (half: number) => Math.abs(x) < half && Math.abs(z) < half;
  const step = x > 0 && x < 4 && z > 0 && z < 4;
  const pool = inside(8);
  const dilated = !pool && inside(10);
  const groundY = (3 * x) / 16;
  const dilatedY =
    2 > groundY ? groundY - DEFAULT_WATER_INFO_UNDERGROUND_DILATION_DEPTH_OFFSET_M : 2;
  const height = step ? 3 / 4 : pool ? 2 / 4 : dilated ? Math.max(0, Math.min(1, dilatedY / 4)) : 0;
  return [
    pool ? FLOW[0] / 20.48 + 0.5 : 0,
    pool ? FLOW[1] / 20.48 + 0.5 : 0,
    height,
    (groundY + 4) / 8,
  ];
}

/** Pass 2 ( WaterInfoFinalize): velocity blur across all texels where sample.z > 0 && WaterZ > GroundZ. */
function expected(px: number, py: number, blurRadius = 1): [number, number, number, number] {
  const center = mergedTexel(px, py);
  const clampedRadius = Math.max(
    0,
    Math.min(MAX_WATER_INFO_VELOCITY_BLUR_RADIUS, Math.trunc(blurRadius)),
  );
  let accumX = 0;
  let accumZ = 0;
  let neighbors = 0;
  for (let dy = -clampedRadius; dy <= clampedRadius; dy++) {
    for (let dx = -clampedRadius; dx <= clampedRadius; dx++) {
      const qx = px + dx;
      const qy = py + dy;
      if (qx < 0 || qy < 0 || qx >= SIZE || qy >= SIZE) continue;
      const sample = mergedTexel(qx, qy);
      if (sample[2] <= 0) continue;
      const waterZ = sample[2] * 4;
      const groundZ = sample[3] * 8 - 4;
      if (waterZ > groundZ) {
        accumX += sample[0];
        accumZ += sample[1];
        neighbors += 1;
      }
    }
  }
  const normX = neighbors > 0 ? accumX / neighbors : 0;
  const normZ = neighbors > 0 ? accumZ / neighbors : 0;
  return [normX, normZ, center[2], center[3]];
}

async function createScene(opts: WaterInfoKernelFeatureOptions = {}) {
  const kernel = await createOwnedHeadlessKernel();
  const createdInfo = createWaterInfoKernelFeature(kernel.assets, {
    supportsCompute: true,
    supportsStorageTexture: true,
    rgba32floatRenderable: true,
    rgba16floatRenderable: true,
    ...opts,
  });
  const info = createdInfo.unwrap();
  let setEnabled: (enabled: boolean) => void = () => {};
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
    water: (subHost) => {
      const reg = subHost.registerFeature(createdInfo);
      if (!reg.ok) throw new Error(reg.error.message);
      setEnabled = (enabled) => {
        subHost.setFeatureEnabled(info.feature.name, enabled);
      };
      return {
        hasSurfaces: false,
        hasAnimatedSurfaces: false,
        isCameraUnderwater: false,
        underwaterStatus: {
          active: false,
          bodyGuid: undefined,
          waterSurfaceYM: 0,
          immersionDepthM: 0,
        },
        syncFeatures() {},
        syncDraws() {},
        syncOpaqueDepth() {},
        readbacks: () => [],
        submitted() {},
        clear() {},
        dispose() {},
      } as never;
    },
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

  let ticket = 9300;
  return {
    host,
    info,
    frame(captures: readonly WaterInfoCapture[]) {
      const scheduled = info.setCaptures(captures).unwrap();
      setEnabled(info.hasScheduledCaptures());
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      return scheduled;
    },
    async read(captures: readonly WaterInfoCapture[], key: string): Promise<Float32Array> {
      const published = info.published(key);
      if (published === undefined) throw Error(`capture ${key} is not published`);
      const float32 = published.gpuFormat === 'rgba32float';
      const id = ++ticket;
      info.setCaptures(captures).unwrap();
      setEnabled(info.hasScheduledCaptures());
      host
        .renderWorld(world, {
          width: 32,
          height: 32,
          extraReadbacks: [
            {
              textureId: published.texture,
              ticketId: id,
              format: published.gpuFormat,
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
    dispose() {
      info.dispose();
      host.dispose();
      kernel.dispose();
    },
  };
}

function worstError(texels: Float32Array, blurRadius = 1): [number, number, number, number] {
  const worst: [number, number, number, number] = [0, 0, 0, 0];
  for (let py = 0; py < SIZE; py++)
    for (let px = 0; px < SIZE; px++) {
      const want = expected(px, py, blurRadius);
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
      expect(scene.frame(captures)).toBe(1);
      expect(scene.info.inspect()).toMatchObject({ activeZones: 1, totalRenders: 1 });

      const texels = await scene.read(captures, 'zone:view');
      const worst = worstError(texels);
      expect(Math.max(...worst), JSON.stringify(worst)).toBeLessThan(1e-4);

      const published = scene.info.published('zone:view');
      expect(published?.context).toMatchObject({
        centerXZ: [0, 0],
        extentXZ: [EXTENT_M, EXTENT_M],
        waterYMaxM: 4,
        groundYMinM: -4,
      });

      // An unchanged capture is not rasterised again, however many frames pass.
      for (let index = 0; index < 4; index++) expect(scene.frame(captures)).toBe(0);
      expect(scene.info.inspect().totalRenders).toBe(1);

      // A new digest drains the pool and step.
      const drained: WaterInfoCapture = {
        ...capture('zone:view', {}, 'scene-2'),
        waterDraws: [],
        dilationDraws: [],
      };
      expect(scene.frame([drained])).toBe(1);
      expect(scene.info.inspect().totalRenders).toBe(2);
      const after = await scene.read([drained], 'zone:view');
      const centre = ((SIZE / 2) * SIZE + SIZE / 2) * 4;
      expect(after[centre]).toBeCloseTo(0, 6);
      expect(after[centre + 2]).toBeCloseTo(0, 5);

      // Without a ground draw, uncovered ground defaults to GroundZMin (NormalizedGroundZ = 0)
      // per WaterInfoMerge:57-58.
      const bare: WaterInfoCapture = {
        ...capture('zone:view', {}, 'scene-3'),
        groundDraws: [],
        waterDraws: [],
        dilationDraws: [],
      };
      scene.frame([bare]);
      const bareInfo = await scene.read([bare], 'zone:view');
      expect(
        bareInfo.filter((_, at) => at % 4 === 3).every((alpha) => Math.abs(alpha) < 1e-6),
      ).toBe(true);

      // Half-float format carries the same picture within fp16 precision.
      const half = [capture('zone:half', { format: 'rgba16f' }, 'scene-half')];
      scene.frame(half);
      const halfWorst = worstError(await scene.read(half, 'zone:half'));
      expect(Math.max(...halfWorst), JSON.stringify(halfWorst)).toBeLessThan(2e-3);
      expect(scene.info.published('zone:view')).toBeUndefined();

      scene.frame([]);
      expect(scene.info.inspect()).toMatchObject({ activeZones: 0, retainedMeshes: 0 });
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('schedules up to maxSlots per frame, catches up remaining dirty zones next frame, and frees retired zones', async () => {
    const maxSlots = 4;
    const scene = await createScene({ maxSlots });
    try {
      const many = Array.from({ length: maxSlots + 1 }, (_, index) => capture(`zone-${index}`));
      const firstScheduled = scene.frame(many);
      expect(firstScheduled).toBe(maxSlots);
      expect(scene.info.inspect()).toMatchObject({
        activeZones: maxSlots + 1,
        totalRenders: maxSlots,
      });

      // Next frame renders the 5th zone automatically
      const secondScheduled = scene.frame(many);
      expect(secondScheduled).toBe(1);
      expect(scene.info.inspect().totalRenders).toBe(maxSlots + 1);

      const last = `zone-${maxSlots}`;
      const worst = worstError(await scene.read(many, last));
      expect(Math.max(...worst), JSON.stringify(worst)).toBeLessThan(1e-4);

      const rest = many.slice(1);
      scene.frame(rest);
      expect(scene.info.published('zone-0')).toBeUndefined();

      scene.frame([]);
      expect(scene.info.inspect()).toMatchObject({ activeZones: 0, retainedMeshes: 0 });
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('runs single-target raster fallback merge cleanly when supportsCompute is false', async () => {
    const scene = await createScene({
      supportsCompute: false,
      supportsStorageTexture: false,
      rgba32floatRenderable: false,
      rgba16floatRenderable: true,
    });
    try {
      expect(scene.info.mode).toBe('raster');
      const items = [capture('zone:raster', { format: 'rgba16f' })];
      expect(scene.frame(items)).toBe(1);
      expect(scene.info.published('zone:raster')).toBeDefined();
      expect(scene.info.inspect()).toMatchObject({
        mode: 'raster',
        activeZones: 1,
        totalRenders: 1,
      });
      const rasterTexels = await scene.read(items, 'zone:raster');
      const rasterWorst = worstError(rasterTexels);
      expect(Math.max(...rasterWorst), JSON.stringify(rasterWorst)).toBeLessThan(2e-3);
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('supports velocityBlurRadius up to 16 and blurs velocity across dilated shore texels', async () => {
    expect(MAX_WATER_INFO_VELOCITY_BLUR_RADIUS).toBe(16);
    const scene = await createScene();
    try {
      const captures = [capture('zone:blur16', { velocityBlurRadius: 16 }, 'blur-16')];
      expect(scene.frame(captures)).toBe(1);
      const texels = await scene.read(captures, 'zone:blur16');
      const worst = worstError(texels, 16);
      expect(Math.max(...worst), JSON.stringify(worst)).toBeLessThan(1e-4);

      const dilatedShoreAt = (32 * SIZE + 48) * 4;
      const farRadiusAt = (32 * SIZE + 59) * 4;
      expect(texels[dilatedShoreAt]).toBeCloseTo(FLOW[0] / 20.48 + 0.5, 4);
      expect(texels[dilatedShoreAt + 1]).toBeCloseTo(FLOW[1] / 20.48 + 0.5, 4);
      expect(texels[farRadiusAt]).toBeCloseTo(FLOW[0] / 20.48 + 0.5, 4);
      expect(texels[farRadiusAt + 1]).toBeCloseTo(FLOW[1] / 20.48 + 0.5, 4);
    } finally {
      scene.dispose();
    }
  }, 120_000);
});
