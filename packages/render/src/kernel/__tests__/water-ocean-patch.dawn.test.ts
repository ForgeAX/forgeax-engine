// The World's spectral ocean patch through `renderWorld` on a real device: the water system's
// patch state follows what the device was given, from the first frame to removal.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { createRenderKernel } from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { Transform, WaterBodyInstance } from '@forgeax/engine-scene';
import {
  WATER_SYSTEM_RESOURCE,
  type WaterAdvancedRecipe,
  type WaterBodyAsset,
  WaterSystem,
  waterOceanPatchOutputNames,
} from '@forgeax/engine-water';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { renderFeatureTextureSource } from '../../features/texture-source';
import { Materials } from '../../materials';
import { KernelRenderHost } from '../kernel-render-host';

const N = 32;
const NOISE = '019ffa97-7000-7000-8000-000000000003';
const RECIPE: WaterAdvancedRecipe = {
  guid: '019ffa97-7000-7000-8000-000000000001',
  contentVersion: 'sha256:ocean-patch-test',
  asset: {
    kind: 'water-simulation-recipe',
    system: 'water-advanced',
    configurationVersion: 1,
    enabledFeatures: ['oceanPatch'],
    materialGuids: [],
    textureGuids: [NOISE],
    oceanPatchConfig: {
      algorithm: 'ocean-spectrum-fft/2',
      windAngleDegrees: 0,
      windSpeedMPerSec: 12,
      noiseTextureGuid: NOISE,
      fftResolution: N,
      domainLengthM: 40,
      normalDomainSizeM: 40,
      gravityMPerSec2: 9.81,
      phillipsAmplitude: 2e-4,
      windAlignment: 2,
      timeScale: 1,
      slosh: 1,
      chopHack: 0.8,
      twiddle: 'positive',
      normalization: 'none',
      normalRtFormat: 'rgba16float',
      gridMesh: null,
    },
  },
};

function halfToFloat(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

async function createScene() {
  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
    })
  ).unwrap();
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const world = new World({ assets: new AssetRegistry() });
  const water = new WaterSystem(() => undefined);
  world.insertResource(WATER_SYSTEM_RESOURCE, water);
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
  let ticket = 9700;
  return {
    host,
    water,
    /** One World step of `delta` seconds and one rendered frame. */
    frame(delta = 0.1) {
      water.oceanPatch()?.update(delta).unwrap();
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
    },
    /** Heights of the field as the device holds it now. */
    async heights(): Promise<Float32Array> {
      const field = host.waterOceanField();
      if (field === undefined) throw Error('no ocean field');
      const id = ++ticket;
      host
        .renderWorld(world, {
          width: 32,
          height: 32,
          extraReadbacks: [{ textureId: field.normalHeight, ticketId: id, format: 'rgba16float' }],
        })
        .unwrap();
      const pixels = (await host.readbackTicket(id)).unwrap().pixels;
      const texels = new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >> 1);
      return Float32Array.from({ length: N * N }, (_, at) => halfToFloat(texels[at * 4 + 3] ?? 0));
    },
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

const SURFACE_MATERIAL = '019ffa97-7000-7000-8000-000000000009';

function oceanBody(): WaterBodyAsset {
  const point = (inputKey: number, x: number, z: number) => ({
    inputKey,
    interpolationMode: 'linear' as const,
    rotationQuat: [0, 0, 0, 1] as const,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 8,
    depthM: 4,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  return {
    kind: 'water-body',
    type: 'ocean',
    spline: {
      closed: true,
      points: [point(0, -32, -32), point(1, 32, -32), point(2, 32, 32), point(3, -32, 32)],
      interpolationVersion: 'water-spline/2',
    },
    baseHeightM: 0,
    overlapPriority: 0,
    maxWaveHeightM: 0.25,
    surfaceMaterialGuid: SURFACE_MATERIAL,
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-32, -32],
      [32, -32],
      [32, 32],
      [-32, 32],
    ],
    oceanExtentM: [64, 64],
    oceanCenterM: [0, 0],
  };
}

/**
 * The picture of a lit water body after the same World steps. The body's material names either
 * the ocean patch output or a texture nobody publishes.
 */
async function surfacePicture(
  named: boolean,
  view: {
    readonly displaces?: boolean;
    readonly eye?: readonly [number, number, number];
    readonly target?: readonly [number, number, number];
  } = {},
): Promise<Uint8Array> {
  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
    })
  ).unwrap();
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  try {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const water = new WaterSystem(() => undefined);
    world.insertResource(WATER_SYSTEM_RESOURCE, water);
    const names = waterOceanPatchOutputNames(RECIPE.guid, world.identity);
    // The registry admits `waterOceanPatchTexture` only on a material whose `waterOceanPatch`
    // static switch is on, and a switched material needs its cooked shader. This test has no
    // cook, so it supplies the admitted value where the water surface reads the material.
    const material = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const patchValues = {
      waterOceanPatchTexture: {
        source: renderFeatureTextureSource(named ? names.materialNormal : 'not-published'),
      },
      oceanPatchDomainM: 6,
      oceanPatchNormalStrength: 1,
    };
    const switches = { waterOceanDisplacement: view.displaces === true };
    type Snapshot = {
      read(handle: number): { ok: boolean; value?: { values?: object; staticSwitches?: object } };
      dispose(): void;
    };
    const registry = assets as unknown as {
      findByGuid: (guid: string) => unknown;
      snapshot: (handle: unknown) => { ok: boolean; value: Snapshot };
    };
    registry.findByGuid = (guid) => (guid === SURFACE_MATERIAL ? material : undefined);
    const snapshot = registry.snapshot.bind(assets);
    registry.snapshot = (handle) => {
      const taken = snapshot(handle);
      if (!taken.ok || Number(handle) !== Number(material)) return taken;
      const inner = taken.value;
      return {
        ok: true,
        value: {
          read(target) {
            const read = inner.read(target);
            return read.ok && read.value !== undefined
              ? {
                  ok: true,
                  value: {
                    ...read.value,
                    staticSwitches: { ...read.value.staticSwitches, ...switches },
                    values: { ...read.value.values, ...patchValues },
                  },
                }
              : read;
          },
          dispose: () => inner.dispose(),
        },
      };
    };
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([-0.3, -0.85, -0.4]),
          color: new Float32Array([1, 0.98, 0.92]),
          intensity: 2.5,
        },
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: WaterBodyInstance, data: { body: assets.create(oceanBody()).unwrap() } },
      )
      .unwrap();
    const eye = view.eye ?? ([0, 9, 9] as const);
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, view.target ?? [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
            clearColor: new Float32Array([0.5, 0.6, 0.8, 1]),
          },
        },
      )
      .unwrap();
    const patch = water.requestOceanPatch(RECIPE).unwrap();
    for (let frame = 1; frame <= 12; frame++) {
      patch.update(1 / 60).unwrap();
      host.renderWorld(world, { width: 128, height: 128, elapsedSeconds: frame / 60 }).unwrap();
    }
    expect(patch.inspect().state.status).toBe('ready');
    patch.update(1 / 60).unwrap();
    host
      .renderWorld(world, {
        width: 128,
        height: 128,
        elapsedSeconds: 13 / 60,
        readbackTicketId: 9900,
      })
      .unwrap();
    return (await host.readbackTicket(9900)).unwrap().pixels;
  } finally {
    host.dispose();
    kernel.dispose();
  }
}

const spread = (a: Float32Array, b: Float32Array) =>
  a.reduce((worst, value, at) => Math.max(worst, Math.abs(value - (b[at] ?? 0))), 0);

describe('water ocean patch [dawn]', () => {
  it('follows the World patch from request to ready, pause, reset and removal', async () => {
    const scene = await createScene();
    try {
      // No patch: nothing registered, nothing held.
      scene.frame();
      expect(scene.host.inspectWaterOcean()).toMatchObject({ active: false, feature: undefined });

      const patch = scene.water.requestOceanPatch(RECIPE).unwrap();
      expect(patch.inspect().state).toMatchObject({ status: 'initializing' });
      // Requested but the World has not advanced its clock: no frame is issued.
      scene.host.renderWorld(new World({ assets: new AssetRegistry() }), { width: 32, height: 32 });
      scene.frame();
      // The first frame allocates and resets; it cannot be the ready frame.
      expect(patch.inspect().state).toMatchObject({ status: 'stale', size: N });
      scene.frame();
      expect(patch.inspect().state).toMatchObject({ status: 'ready', size: N });
      const status = scene.host.inspectWaterOcean();
      expect(status.active).toBe(true);
      // The recipe names a noise texture this World does not hold.
      expect(status.issues).toEqual([{ kind: 'noise-unavailable', guid: NOISE }]);
      expect(status.feature).toMatchObject({ size: N, bytes: N * N * 64, spectrumBuilds: 1 });
      expect(scene.host.waterOceanField()).toMatchObject({ size: N, domainLengthM: 40 });

      // The sea moves with the patch clock.
      for (let index = 0; index < 8; index++) scene.frame();
      const early = await scene.heights();
      for (let index = 0; index < 20; index++) scene.frame();
      const late = await scene.heights();
      const peak = early.reduce((worst, value) => Math.max(worst, Math.abs(value)), 0);
      expect(peak).toBeGreaterThan(0.05);
      expect(spread(early, late)).toBeGreaterThan(peak * 0.1);

      // Paused: the patch reports it, no transform runs, the field stays.
      patch.setPaused(true);
      scene.frame();
      const held = await scene.heights();
      const transforms = scene.host.inspectWaterOcean().feature?.transforms;
      for (let index = 0; index < 5; index++) scene.frame();
      expect(patch.inspect().state.status).toBe('paused');
      expect(scene.host.inspectWaterOcean().feature?.transforms).toBe(transforms);
      expect(spread(held, await scene.heights())).toBe(0);
      patch.setPaused(false);
      scene.frame();
      scene.frame();
      expect(patch.inspect().state.status).toBe('ready');

      // Reset: a new generation and the same sea from time zero, on the spectrum already built.
      const generation = patch.inspect().state;
      patch.reset();
      scene.frame(0);
      scene.frame(0);
      scene.frame(0);
      const after = patch.inspect().state;
      expect(after).toMatchObject({ status: 'ready', size: N });
      expect((after as { generation: number }).generation).toBeGreaterThan(
        (generation as { generation: number }).generation,
      );
      expect(scene.host.inspectWaterOcean().feature?.spectrumBuilds).toBe(1);
      const restarted = await scene.heights();
      patch.reset();
      scene.frame(0);
      scene.frame(0);
      scene.frame(0);
      expect(spread(restarted, await scene.heights())).toBe(0);

      // Removal frees the textures and the field.
      scene.water.removeOceanPatch();
      scene.frame();
      expect(scene.host.waterOceanField()).toBeUndefined();
      expect(scene.host.inspectWaterOcean()).toMatchObject({
        active: false,
        feature: { size: 0, bytes: 0 },
      });
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('shades a water body with the field when its material names the patch output', async () => {
    const changed = (a: Uint8Array, b: Uint8Array) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4)
        if (
          Math.abs((a[i] ?? 0) - (b[i] ?? 0)) +
            Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) +
            Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0)) >
          6
        )
          count++;
      return count;
    };
    const plain = await surfacePicture(false);
    const plainAgain = await surfacePicture(false);
    const shaded = await surfacePicture(true);
    const report = JSON.stringify({
      noise: changed(plain, plainAgain),
      shaded: changed(plain, shaded),
    });
    // Same steps, same picture: what differs below is the field alone.
    expect(changed(plain, plainAgain), report).toBe(0);
    expect(changed(plain, shaded), report).toBeGreaterThan(1500);
  }, 120_000);

  it('raises the surface by a tiled field only when the material asks for displacement', async () => {
    // From just over the water looking level along +x, the far water meets the sky in a
    // straight line. Row of the first water pixel in each column, from the sky colour at the top.
    const skyline = (pixels: Uint8Array) => {
      const rows: number[] = [];
      for (let x = 8; x < 120; x++) {
        let y = 0;
        while (
          y < 128 &&
          Math.abs((pixels[(y * 128 + x) * 4] ?? 0) - (pixels[x * 4] ?? 0)) < 12 &&
          Math.abs((pixels[(y * 128 + x) * 4 + 2] ?? 0) - (pixels[x * 4 + 2] ?? 0)) < 12
        )
          y++;
        rows.push(y);
      }
      return rows;
    };
    const span = (rows: number[]) => Math.max(...rows) - Math.min(...rows);
    const view = { eye: [-20, 1.2, 0], target: [0, 1.2, 0] } as const;
    const flat = skyline(await surfacePicture(true, view));
    const raised = skyline(await surfacePicture(true, { ...view, displaces: true }));
    expect(Math.min(...flat)).toBeGreaterThan(8);
    expect(Math.max(...flat)).toBeLessThan(120);
    expect(span(flat)).toBeLessThanOrEqual(1);
    expect(span(raised)).toBeGreaterThanOrEqual(3);
  });
});
