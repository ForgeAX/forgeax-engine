// The advanced water pass on a real device: caustics are focused by the body's own waves and
// carried by its flow, and the waterline sits where the drawn surface crosses the camera.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { createRenderKernel, type WaterAdvancedRuntimeParams } from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { Transform, WaterBodyInstance } from '@forgeax/engine-scene';
import type { WaterBodyAsset } from '@forgeax/engine-water';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Materials } from '../../materials';
import { resolveBodyCookedWaves } from '../ecs-water-slw';
import { KernelRenderHost } from '../kernel-render-host';

const SIZE = 256;

function halfToFloat(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

async function createHost() {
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
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const camera = (
    eye: [number, number, number],
    target: [number, number, number],
    up: [number, number, number],
  ) =>
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, target, up),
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
  return {
    host,
    assets,
    world,
    camera,
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

function oceanAsset(): WaterBodyAsset {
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
    maxWaveHeightM: 0.4,
    surfaceMaterialGuid: '00000000-0000-0000-0000-000000000001',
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

describe('advanced water waves [dawn]', () => {
  it('focuses caustics by the body waves and carries them with its flow', async () => {
    const scene = await createHost();
    try {
      // A grey floor 2 m under the water level, seen from straight above.
      const box = scene.assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      scene.world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, -2.2, 0]), scale: new Float32Array([40, 0.4, 40]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: {
              materials: [scene.assets.create(Materials.unlit([0.4, 0.4, 0.4, 1])).unwrap()],
            },
          },
        )
        .unwrap();
      scene.camera([0, 6, 0], [0, 0, 0], [0, 0, -1]);
      const halfWidthM = 8 * Math.tan(Math.PI / 6);
      const texelM = (2 * halfWidthM) / SIZE;
      const water = scene.host.enableWaterAdvanced({ enabled: true }).unwrap();
      const wave = { amplitudeM: 0.3, kPerM: (2 * Math.PI) / 6 };
      const depthM = 2;
      let ticket = 9300;
      /** Linear green of the frame, a row at a time. */
      const picture = async (
        patch: Partial<WaterAdvancedRuntimeParams> & {
          waves?: boolean;
          flowXZ?: [number, number];
        },
        elapsedSeconds: number,
      ) => {
        water.setParams({
          active: true,
          sunDirection: [0, 1, 0],
          // As clear as the pass allows, so depth changes the picture through the caustics only.
          absorptionRgb: [0.01, 0.01, 0.01],
          foamIntensity: 0,
          causticsIntensity: 1,
          ...patch,
          bodies: [
            {
              level: 0,
              waveAmplitude: 0.1,
              boundsMinXZ: [-50, -50],
              boundsMaxXZ: [50, 50],
              waves: [1, 0, wave.amplitudeM, wave.kPerM, 0],
              waveCount: patch.waves === true ? 1 : 0,
              flowXZ: patch.flowXZ ?? [0, 0],
            },
          ],
        });
        const id = ++ticket;
        scene.host
          .renderWorld(scene.world, {
            width: SIZE,
            height: SIZE,
            elapsedSeconds,
            hdrReadbackTicketId: id,
          })
          .unwrap();
        const pixels = (await scene.host.readbackTicket(id)).unwrap().pixels;
        const halves = new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >> 1);
        return Float32Array.from({ length: SIZE * SIZE }, (_, at) =>
          halfToFloat(halves[at * 4 + 1] ?? 0),
        );
      };

      const flatDark = await picture({ causticsIntensity: 0 }, 0);
      const flat = await picture({}, 0);
      const wavedDark = await picture({ causticsIntensity: 0, waves: true }, 0);
      const waved = await picture({ waves: true }, 0);
      // The caustic light of the waved body over that of the flat body is the focusing of the
      // wave at that place: 1 / |1 + depth * n * h''|, the depth measured from the waved surface,
      // times the pass's fade of caustics with depth, exp(-0.25 * depth).
      let worst = 0;
      let worstAcross = 0;
      let compared = 0;
      let lowest = Number.POSITIVE_INFINITY;
      let highest = 0;
      for (let py = 0; py < SIZE; py++)
        for (let px = 0; px < SIZE; px++) {
          const at = py * SIZE + px;
          const detail = (flat[at] ?? 0) - (flatDark[at] ?? 0);
          if (detail < 0.02) continue;
          const focusAt = (texel: number) => {
            const x = -halfWidthM + (texel + 0.5) * texelM;
            const cosine = Math.cos(wave.kPerM * x);
            const curve = -wave.amplitudeM * wave.kPerM ** 2 * cosine;
            const lift = wave.amplitudeM * cosine;
            return Math.exp(-0.25 * lift) / Math.abs(1 + (depthM + lift) * 0.248 * curve);
          };
          const measured = ((waved[at] ?? 0) - (wavedDark[at] ?? 0)) / detail;
          worst = Math.max(worst, Math.abs(measured - focusAt(px)));
          worstAcross = Math.max(worstAcross, Math.abs(measured - focusAt(py)));
          lowest = Math.min(lowest, measured);
          highest = Math.max(highest, measured);
          compared++;
        }
      expect(compared).toBeGreaterThan(2000);
      expect(worst, JSON.stringify({ worst, worstAcross, lowest, highest, compared })).toBeLessThan(
        0.05,
      );
      // Dimmer under the troughs, brighter under the crests: 0.946 and 1.142 by the formula.
      expect(lowest).toBeLessThan(0.96);
      expect(highest).toBeGreaterThan(1.1);

      // A flow of 32 texels a second moves the ripple pattern 32 texels in one second.
      const still = await picture({}, 1);
      const flowing = await picture({ flowXZ: [32 * texelM, 0] }, 1);
      let moved = 0;
      let unmoved = 0;
      let count = 0;
      for (let py = 0; py < SIZE; py++)
        for (let px = 32; px < SIZE; px++) {
          const at = py * SIZE + px;
          moved += Math.abs((flowing[at] ?? 0) - (still[at - 32] ?? 0));
          unmoved += Math.abs((flowing[at] ?? 0) - (still[at] ?? 0));
          count++;
        }
      expect(unmoved / count).toBeGreaterThan(0.01);
      expect(moved / count, JSON.stringify({ moved, unmoved, count })).toBeLessThan(
        (unmoved / count) * 0.1,
      );
    } finally {
      scene.dispose();
    }
  });

  it('puts the waterline where the drawn surface crosses the camera', async () => {
    const scene = await createHost();
    try {
      scene.world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.3, -0.85, -0.4]),
            color: new Float32Array([1, 0.98, 0.92]),
            intensity: 2.5,
          },
        })
        .unwrap();
      const asset = oceanAsset();
      scene.world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: WaterBodyInstance, data: { body: scene.assets.create(asset).unwrap() } },
        )
        .unwrap();
      // The camera sits at the rest level and looks along the surface.
      scene.camera([0, 0, 0], [0, 0, -10], [0, 1, 0]);
      // The four largest waves the surface is drawn with, evaluated at the camera.
      const waves = [...resolveBodyCookedWaves(scene.assets as never, asset).waves]
        .map((wave, index) => ({ wave, index }))
        .sort((a, b) => b.wave.amplitudeM - a.wave.amplitudeM || a.index - b.index)
        .slice(0, 4)
        .map((row) => row.wave);
      const heightAt = (seconds: number) =>
        waves.reduce(
          (sum, wave) => sum + wave.amplitudeM * Math.cos(-wave.omegaPerSec * seconds),
          0,
        );
      const timeFor = (height: number) => {
        for (let seconds = 0; seconds < 120; seconds += 0.002)
          if (Math.abs(heightAt(seconds) - height) < 0.0005) return seconds;
        throw Error(`the waves never reach ${height} m at the camera`);
      };
      let ticket = 9400;
      /** The row where the waterline band is brightest against its surroundings. */
      const bandRow = async (seconds: number) => {
        const id = ++ticket;
        scene.host
          .renderWorld(scene.world, {
            width: SIZE,
            height: SIZE,
            elapsedSeconds: seconds,
            readbackTicketId: id,
          })
          .unwrap();
        const pixels = (await scene.host.readbackTicket(id)).unwrap().pixels;
        const rows = Float32Array.from({ length: SIZE }, (_, y) => {
          let sum = 0;
          for (let x = 0; x < SIZE; x++) {
            const at = (y * SIZE + x) * 4;
            sum += (pixels[at] ?? 0) + (pixels[at + 1] ?? 0) + (pixels[at + 2] ?? 0);
          }
          return sum / (3 * SIZE);
        });
        let best = -1;
        let bestBump = 0;
        // The band is about 18 rows wide; the horizon at the middle row is left out.
        for (let y = 24; y < SIZE - 24; y++) {
          if (Math.abs(y - SIZE / 2) < 20) continue;
          const bump = (rows[y] ?? 0) - ((rows[y - 18] ?? 0) + (rows[y + 18] ?? 0)) / 2;
          if (bump > bestBump) {
            bestBump = bump;
            best = y;
          }
        }
        return { row: best, bump: bestBump };
      };
      // Warm-up frame: the pass reads the waves the surface was drawn with.
      scene.host.renderWorld(scene.world, { width: SIZE, height: SIZE }).unwrap();
      expect(scene.host.getSubsystemsStatus().waterAdvancedActive).toBe(true);
      const band = 0.12;
      const predicted = (height: number) => (0.5 + (0 - height) / (2 * band)) * SIZE;
      // Under water the pass fogs the band out, so both positions are taken above the surface.
      const above = await bandRow(timeFor(-0.09));
      const below = await bandRow(timeFor(-0.04));
      const report = JSON.stringify({ above, below, want: [predicted(-0.09), predicted(-0.04)] });
      expect(above.bump, report).toBeGreaterThan(2);
      expect(below.bump, report).toBeGreaterThan(2);
      expect(Math.abs(above.row - predicted(-0.09)), report).toBeLessThanOrEqual(3);
      expect(Math.abs(below.row - predicted(-0.04)), report).toBeLessThanOrEqual(3);
    } finally {
      scene.dispose();
    }
  });
});
