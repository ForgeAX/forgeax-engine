// Spectral ocean field on a real device: the output is compared with a CPU inverse transform of
// the spectrum the device itself produced, evolved to the same time in double precision.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { createRenderKernel } from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import {
  WATER_OCEAN_FFT_KERNEL_FEATURE,
  type WaterOceanFftConfig,
  type WaterOceanFftInput,
} from '../../water/ocean-fft-kernel-feature';
import { KernelRenderHost } from '../kernel-render-host';

const N = 32;
const CONFIG: WaterOceanFftConfig = {
  fftResolution: N,
  domainLengthM: 40,
  normalDomainSizeM: 40,
  gravityMPerSec2: 9.81,
  phillipsAmplitude: 2e-4,
  windAngleDegrees: 0,
  windSpeedMPerSec: 12,
  windAlignment: 2,
  timeScale: 1,
};
const CHOP = 0.8;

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
const floats = (pixels: Uint8Array): Float32Array =>
  new Float32Array(pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + pixels.byteLength));

/** Height and horizontal displacement by a direct inverse transform of the spectrum at `time`. */
function reference(spectrum: Float32Array, time: number) {
  const re = new Float64Array(N * N);
  const im = new Float64Array(N * N);
  const fre = new Float64Array(N * N);
  const fim = new Float64Array(N * N);
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const kx = (2 * Math.PI * (x - N / 2)) / CONFIG.domainLengthM;
      const kz = (2 * Math.PI * (y - N / 2)) / CONFIG.domainLengthM;
      const len = Math.hypot(kx, kz);
      if (len < 1e-6) continue;
      const at = (y * N + x) * 4;
      const [a, b, p, q] = [spectrum[at], spectrum[at + 1], spectrum[at + 2], spectrum[at + 3]] as [
        number,
        number,
        number,
        number,
      ];
      const phase = Math.sqrt(CONFIG.gravityMPerSec2 * len) * time;
      const c = Math.cos(phase);
      const s = Math.sin(phase);
      const hr = a * c - b * s + (p * c - q * s);
      const hi = a * s + b * c + (-p * s - q * c);
      re[y * N + x] = hr;
      im[y * N + x] = hi;
      // Dx + i Dz with D = -i k^ h on each axis.
      const dx = (kx / len) * CHOP;
      const dz = (kz / len) * CHOP;
      fre[y * N + x] = dx * hi - dz * -hr;
      fim[y * N + x] = dx * -hr + dz * hi;
    }
  const height = new Float64Array(N * N);
  const dispX = new Float64Array(N * N);
  const dispZ = new Float64Array(N * N);
  for (let my = 0; my < N; my++)
    for (let mx = 0; mx < N; mx++) {
      let h = 0;
      let dx = 0;
      let dz = 0;
      for (let y = 0; y < N; y++)
        for (let x = 0; x < N; x++) {
          const angle = (2 * Math.PI * (x * mx + y * my)) / N;
          const c = Math.cos(angle);
          const s = Math.sin(angle);
          const at = y * N + x;
          h += (re[at] as number) * c - (im[at] as number) * s;
          dx += (fre[at] as number) * c - (fim[at] as number) * s;
          dz += (fre[at] as number) * s + (fim[at] as number) * c;
        }
      const sign = (mx + my) % 2 === 0 ? 1 : -1;
      height[my * N + mx] = h * sign;
      dispX[my * N + mx] = dx * sign;
      dispZ[my * N + mx] = dz * sign;
    }
  return { height, dispX, dispZ };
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
  const fft = host.enableWaterOceanFft().unwrap();
  host.setFeatureEnabled(WATER_OCEAN_FFT_KERNEL_FEATURE, true);
  let ticket = 9500;
  const input = (timeSeconds: number, patch: Partial<WaterOceanFftInput> = {}) => ({
    config: CONFIG,
    displacementScale: CHOP,
    timeSeconds,
    revision: 1,
    paused: false,
    ...patch,
  });
  return {
    fft,
    input,
    /** Renders one frame at `time` and reads the three textures back after it. */
    async frame(work: WaterOceanFftInput | undefined, read = false) {
      const admitted = fft.set(work);
      const output = fft.output();
      if (!read || output === undefined) {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        return { admitted };
      }
      const tickets = [++ticket, ++ticket, ++ticket] as const;
      host
        .renderWorld(world, {
          width: 32,
          height: 32,
          extraReadbacks: [
            { textureId: output.spectrum, ticketId: tickets[0], format: 'rgba32float' },
            { textureId: output.normalHeight, ticketId: tickets[1], format: 'rgba16float' },
            { textureId: output.displacement, ticketId: tickets[2], format: 'rgba16float' },
          ],
        })
        .unwrap();
      return {
        admitted,
        spectrum: floats((await host.readbackTicket(tickets[0])).unwrap().pixels),
        normalHeight: halves((await host.readbackTicket(tickets[1])).unwrap().pixels),
        displacement: halves((await host.readbackTicket(tickets[2])).unwrap().pixels),
      };
    },
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

describe('water ocean FFT [dawn]', () => {
  it('matches a CPU inverse transform of its own spectrum, tiles and follows time', async () => {
    const scene = await createScene();
    try {
      await scene.frame(scene.input(0));
      await scene.frame(scene.input(1.5));
      const first = await scene.frame(scene.input(1.5), true);
      const spectrum = first.spectrum as Float32Array;
      const out = first.normalHeight as Float32Array;
      const disp = first.displacement as Float32Array;
      expect(scene.fft.output()).toMatchObject({ size: N, valid: true, domainLengthM: 40 });
      expect(scene.fft.inspect()).toMatchObject({
        size: N,
        bytes: N * N * 64,
        spectrumBuilds: 1,
        transforms: 3,
      });

      const expected = reference(spectrum, 1.5);
      let peak = 0;
      let peakDisp = 0;
      let worst = 0;
      let worstDisp = 0;
      let worstNormal = 0;
      let wrap = 0;
      let interior = 0;
      const spacing = CONFIG.normalDomainSizeM / N;
      const height = (x: number, y: number) =>
        expected.height[((y + N) % N) * N + ((x + N) % N)] as number;
      for (let y = 0; y < N; y++)
        for (let x = 0; x < N; x++) {
          const at = y * N + x;
          peak = Math.max(peak, Math.abs(expected.height[at] as number));
          peakDisp = Math.max(peakDisp, Math.abs(expected.dispX[at] as number));
          worst = Math.max(worst, Math.abs((out[at * 4 + 3] as number) - height(x, y)));
          worstDisp = Math.max(
            worstDisp,
            Math.abs((disp[at * 4] as number) - (expected.dispX[at] as number)),
            Math.abs((disp[at * 4 + 1] as number) - (expected.dispZ[at] as number)),
          );
          const sx = (height(x + 1, y) - height(x - 1, y)) / (2 * spacing);
          const sz = (height(x, y + 1) - height(x, y - 1)) / (2 * spacing);
          const length = Math.hypot(sx, 1, sz);
          worstNormal = Math.max(
            worstNormal,
            Math.abs((out[at * 4] as number) + sx / length),
            Math.abs((out[at * 4 + 1] as number) - 1 / length),
            Math.abs((out[at * 4 + 2] as number) + sz / length),
          );
          const step = Math.abs(
            (out[at * 4 + 3] as number) - (out[(y * N + ((x + 1) % N)) * 4 + 3] as number),
          );
          if (x === N - 1) wrap = Math.max(wrap, step);
          else interior = Math.max(interior, step);
        }
      const report = JSON.stringify({
        peak,
        worst,
        peakDisp,
        worstDisp,
        worstNormal,
        wrap,
        interior,
      });
      expect(peak, report).toBeGreaterThan(0.05);
      expect(worst / peak, report).toBeLessThan(1e-3);
      expect(worstDisp / peakDisp, report).toBeLessThan(2e-3);
      expect(worstNormal, report).toBeLessThan(5e-3);
      expect(wrap, report).toBeLessThanOrEqual(interior);

      // Wind along +X: the spectrum carries its energy along the wind, not across it.
      let along = 0;
      let across = 0;
      for (let y = 0; y < N; y++)
        for (let x = 0; x < N; x++) {
          const kx = x - N / 2;
          const kz = y - N / 2;
          const len = Math.hypot(kx, kz);
          if (len === 0) continue;
          const at = (y * N + x) * 4;
          const energy = (spectrum[at] as number) ** 2 + (spectrum[at + 1] as number) ** 2;
          if (Math.abs(kx) / len > 0.9) along += energy;
          if (Math.abs(kx) / len < 0.3) across += energy;
        }
      expect(along).toBeGreaterThan(across * 20);

      // Another time gives another field; the first time gives the first field again.
      const other = await scene.frame(scene.input(4), true);
      let moved = 0;
      for (let at = 0; at < N * N; at++)
        moved = Math.max(
          moved,
          Math.abs((other.normalHeight?.[at * 4 + 3] as number) - (out[at * 4 + 3] as number)),
        );
      expect(moved).toBeGreaterThan(peak * 0.1);
      const again = await scene.frame(scene.input(1.5), true);
      expect(Array.from(again.normalHeight as Float32Array)).toEqual(Array.from(out));
      expect(scene.fft.inspect().spectrumBuilds).toBe(1);
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('keeps its output while paused, rebuilds on a new revision and frees what it held', async () => {
    const scene = await createScene();
    try {
      const running = await scene.frame(scene.input(2), true);
      const settled = await scene.frame(scene.input(2), true);
      const before = scene.fft.inspect().transforms;
      const paused = await scene.frame(scene.input(9, { paused: true }), true);
      expect(scene.fft.inspect().transforms).toBe(before);
      expect(Array.from(paused.normalHeight as Float32Array)).toEqual(
        Array.from(settled.normalHeight as Float32Array),
      );
      expect(running.admitted.ok).toBe(true);

      // A new revision draws new random pairs: a different sea from the same settings.
      await scene.frame(scene.input(2, { revision: 2 }));
      const reseeded = await scene.frame(scene.input(2, { revision: 2 }), true);
      expect(scene.fft.inspect().spectrumBuilds).toBe(2);
      let changed = 0;
      for (let at = 0; at < N * N; at++)
        changed = Math.max(
          changed,
          Math.abs(
            (reseeded.normalHeight?.[at * 4 + 3] as number) -
              (settled.normalHeight?.[at * 4 + 3] as number),
          ),
        );
      expect(changed).toBeGreaterThan(0.01);

      const refused = await scene.frame(
        scene.input(2, { config: { ...CONFIG, fftResolution: 48 } }),
      );
      expect(refused.admitted).toMatchObject({ ok: false, error: 'resolution-unsupported' });
      expect(scene.fft.inspect()).toMatchObject({ size: 0, bytes: 0 });
      await scene.frame(scene.input(2));
      expect(scene.fft.inspect().bytes).toBe(N * N * 64);
      await scene.frame(undefined);
      expect(scene.fft.output()).toBeUndefined();
      expect(scene.fft.inspect().bytes).toBe(0);
    } finally {
      scene.dispose();
    }
  }, 120_000);
});
