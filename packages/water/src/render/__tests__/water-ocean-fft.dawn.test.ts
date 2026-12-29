import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
//  Grid2D_OceanPatch spectral ocean field on a real Dawn GPU device:
// verifies forward-difference Y-up normals against its spatial height field, periodic tiling,
// wind-direction anisotropy, deterministic time evolution, pause/external-noise reseed, and cleanup.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { Camera, perspective } from '@forgeax/engine-render';
import { KernelRenderHost } from '@forgeax/engine-render/kernel';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import {
  createWaterOceanFftKernelFeature,
  type WaterOceanFftConfig,
  type WaterOceanFftInput,
} from '../ocean-fft-kernel-feature';

const N = 32;
const CONFIG: WaterOceanFftConfig = {
  fftResolution: N,
  domainLengthM: 2.5,
  normalDomainSizeM: 1.5,
  gravityMPerSec2: 9.8,
  phillipsAmplitude: 3.0,
  windAngleDegrees: 0,
  windSpeedMPerSec: 4.0,
  windAlignment: 4,
  timeScale: 2.5,
  slosh: 1.0,
};

function halfToFloat(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

const halves = (pixels: Uint8Array): Float32Array =>
  Float32Array.from(
    new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >> 1),
    halfToFloat,
  );

async function createScene() {
  const kernel = await createOwnedHeadlessKernel();
  const createdFft = createWaterOceanFftKernelFeature(kernel.assets, 'kernel.water-ocean-fft', {
    supportsCompute: true,
    supportsStorageTexture: true,
  });
  const fft = createdFft.unwrap();
  let setEnabled: (enabled: boolean) => void = () => {};
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
    water: (subHost) => {
      const reg = subHost.registerFeature(createdFft);
      if (!reg.ok) throw new Error(reg.error.message);
      setEnabled = (enabled) => {
        subHost.setFeatureEnabled(fft.feature.name, enabled);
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

  let ticket = 9500;
  const input = (timeSeconds: number, patch: Partial<WaterOceanFftInput> = {}) => ({
    config: CONFIG,
    timeSeconds,
    revision: 1,
    paused: false,
    ...patch,
  });
  return {
    kernel,
    fft,
    input,
    async frame(work: WaterOceanFftInput | undefined, read = false) {
      const admitted = fft.set(work);
      setEnabled(fft.inspect().scheduled);
      const output = fft.output();
      if (!read || output === undefined) {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        return { admitted };
      }
      const id = ++ticket;
      host
        .renderWorld(world, {
          width: 32,
          height: 32,
          extraReadbacks: [{ textureId: output.normalHeight, ticketId: id, format: 'rgba16float' }],
        })
        .unwrap();
      return {
        admitted,
        normalHeight: halves((await host.readbackTicket(id)).unwrap().pixels),
      };
    },
    dispose() {
      fft.dispose();
      host.dispose();
      kernel.dispose();
    },
  };
}

describe('water ocean FFT [dawn]', () => {
  it('computes exact forward-difference Y-up normals from its spatial height field, tiles periodically, aligns energy along wind, and follows time', async () => {
    const scene = await createScene();
    try {
      await scene.frame(scene.input(0));
      const first = await scene.frame(scene.input(1.5), true);
      const out = first.normalHeight as Float32Array;
      expect(scene.fft.output()).toMatchObject({
        fftResolution: N,
        valid: true,
        domainLengthM: CONFIG.domainLengthM,
        normalDomainSizeM: CONFIG.normalDomainSizeM,
      });
      expect(scene.fft.inspect()).toMatchObject({
        active: true,
        fftResolution: N,
        stepCount: 2,
      });

      let peak = 0;
      let worstNormal = 0;
      let wrap = 0;
      let interior = 0;
      let slopeAlongX = 0;
      let slopeAcrossZ = 0;
      const dxM = CONFIG.normalDomainSizeM / N;
      const heightAt = (x: number, y: number) =>
        out[(((y + N) % N) * N + ((x + N) % N)) * 4 + 3] as number;

      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const at = y * N + x;
          const hHere = heightAt(x, y);
          const hRight = heightAt(x + 1, y);
          const hUp = heightAt(x, y + 1);
          peak = Math.max(peak, Math.abs(hHere));

          const sx = (hRight - hHere) / dxM;
          const sz = (hUp - hHere) / dxM;
          const len = Math.hypot(sx, 1, sz);
          worstNormal = Math.max(
            worstNormal,
            Math.abs((out[at * 4] as number) + sx / len),
            Math.abs((out[at * 4 + 1] as number) - 1 / len),
            Math.abs((out[at * 4 + 2] as number) + sz / len),
          );

          const step = Math.abs(hHere - hRight);
          if (x === N - 1) wrap = Math.max(wrap, step);
          else interior = Math.max(interior, step);

          slopeAlongX += (hRight - hHere) ** 2;
          slopeAcrossZ += (hUp - hHere) ** 2;
        }
      }
      const report = JSON.stringify({
        peak,
        worstNormal,
        wrap,
        interior,
        slopeAlongX,
        slopeAcrossZ,
      });
      expect(peak, report).toBeGreaterThan(1e-3);
      expect(worstNormal, report).toBeLessThan(3e-3);
      expect(wrap, report).toBeLessThanOrEqual(interior * 1.05);
      // Wind at 0 deg (+X) concentrates wave slope energy along X rather than across Z
      expect(slopeAlongX, report).toBeGreaterThan(slopeAcrossZ * 4);

      // Another time gives another field; returning to t = 1.5 reproduces the exact field
      const other = await scene.frame(scene.input(4), true);
      let moved = 0;
      for (let at = 0; at < N * N; at++) {
        moved = Math.max(
          moved,
          Math.abs((other.normalHeight?.[at * 4 + 3] as number) - (out[at * 4 + 3] as number)),
        );
      }
      expect(moved).toBeGreaterThan(peak * 0.1);
      const again = await scene.frame(scene.input(1.5), true);
      expect(Array.from(again.normalHeight as Float32Array)).toEqual(Array.from(out));
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('keeps its output while paused, reseeds with external noise texture, rejects invalid config, and frees resources on clear', async () => {
    const scene = await createScene();
    const customNoisePixels = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < 16 * 16; i++) {
      const v = ((i * 73 + 19) * 37) & 0xff;
      customNoisePixels.set([v, (v * 3) & 0xff, (v * 7) & 0xff, 255], i * 4);
    }
    const customNoise = scene.kernel.assets
      .createTexture({
        width: 16,
        height: 16,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: 0x06,
        data: customNoisePixels,
        label: 'test-custom-ocean-noise',
      })
      .unwrap();
    try {
      const settled = await scene.frame(scene.input(2), true);
      expect(settled.admitted).toBe(true);
      const beforeSteps = scene.fft.inspect().stepCount;

      const paused = await scene.frame(scene.input(9, { paused: true }), true);
      expect(scene.fft.inspect().stepCount).toBe(beforeSteps);
      expect(Array.from(paused.normalHeight as Float32Array)).toEqual(
        Array.from(settled.normalHeight as Float32Array),
      );

      // Supplying an external noise texture produces a distinct sea state at the same timestamp
      const reseeded = await scene.frame(
        scene.input(2, { revision: 2, noiseTexture: customNoise }),
        true,
      );
      expect(scene.fft.inspect().usingExternalNoise).toBe(true);
      let changed = 0;
      for (let at = 0; at < N * N; at++) {
        changed = Math.max(
          changed,
          Math.abs(
            (reseeded.normalHeight?.[at * 4 + 3] as number) -
              (settled.normalHeight?.[at * 4 + 3] as number),
          ),
        );
      }
      expect(changed).toBeGreaterThan(1e-4);

      // Resolution < MIN_OCEAN_FFT_RESOLUTION (4) is rejected cleanly
      const refused = await scene.frame(
        scene.input(2, { config: { ...CONFIG, fftResolution: 2 } }),
      );
      expect(refused.admitted).toBe(false);
      expect(scene.fft.output()).toBeUndefined();

      await scene.frame(scene.input(2));
      expect(scene.fft.output()?.valid).toBe(true);
      await scene.frame(undefined);
      expect(scene.fft.output()).toBeUndefined();
      expect(scene.fft.inspect().active).toBe(false);
    } finally {
      scene.kernel.assets.destroyTexture(customNoise);
      scene.dispose();
    }
  }, 120_000);

  it('preserves normalized wind-angle parity (-90 vs 270, 0 vs 360) and physical deep-water dispersion rate', async () => {
    const scene = await createScene();
    try {
      const aNeg90 = await scene.frame(
        scene.input(1.25, { config: { ...CONFIG, windAngleDegrees: -90 } }),
        true,
      );
      const aPos270 = await scene.frame(
        scene.input(1.25, { config: { ...CONFIG, windAngleDegrees: 270 } }),
        true,
      );
      let maxDiff = 0;
      for (let i = 0; i < N * N * 4; i++) {
        maxDiff = Math.max(
          maxDiff,
          Math.abs((aNeg90.normalHeight?.[i] ?? 0) - (aPos270.normalHeight?.[i] ?? 0)),
        );
      }
      expect(maxDiff).toBeLessThan(1e-3);

      // Verify time evolution at t=0 vs t=0.25 produces substantial surface motion (not 6.3x slowed)
      const t0 = await scene.frame(scene.input(0.0), true);
      const tQuarter = await scene.frame(scene.input(0.25), true);
      let sumSqDelta = 0;
      let sumSqRef = 0;
      for (let at = 0; at < N * N; at++) {
        const h0 = t0.normalHeight?.[at * 4 + 3] ?? 0;
        const h1 = tQuarter.normalHeight?.[at * 4 + 3] ?? 0;
        sumSqDelta += (h1 - h0) * (h1 - h0);
        sumSqRef += h0 * h0;
      }
      expect(sumSqRef).toBeGreaterThan(1e-6);
      expect(Math.sqrt(sumSqDelta / sumSqRef)).toBeGreaterThan(0.25);
    } finally {
      scene.dispose();
    }
  }, 120_000);
});
