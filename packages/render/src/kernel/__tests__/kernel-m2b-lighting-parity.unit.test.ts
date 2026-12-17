// Unit tests for Kernel LightingChannels (32-bit unsigned bitmask, lossless NaN bit patterns)
// and PointLight/SpotLight extended source (sourceRadius / sourceLength) extraction.

import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { type RenderObjectId, SceneDeltaWriter } from '@forgeax/engine-render-kernel';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { PointLight } from '../../components/point-light';
import { SpotLight } from '../../components/spot-light';
import { extractWorldViewToKernel } from '../ecs-extract';

describe('Kernel LightingChannels & extended light source extraction', () => {
  it('extracts 32-bit lightingChannels, tube sourceHalfAxis, sourceRadius, and zero default skylight', () => {
    const world = new World();
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [0, 0, -1], intensity: 2, lightingChannels: 0x8000_0000 },
      })
      .unwrap();
    // Rotate PointLight +Y axis 90 deg around Z -> local +Y maps to world (-1, 0, 0).
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([1, 2, 3]),
            quat: quat.fromAxisAngle(quat.create(), [0, 0, 1], Math.PI / 2),
          },
        },
        {
          component: PointLight,
          data: {
            intensity: 50,
            lightingChannels: 2,
            sourceRadius: 0.05,
            sourceLength: 1.4,
          },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 4, -5]) } },
        {
          component: SpotLight,
          data: {
            direction: [0, -2, 0],
            intensity: 100,
            lightingChannels: 0,
            sourceRadius: 0.03,
            sourceLength: 1.2,
          },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 5]) } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
        },
      )
      .unwrap();

    propagateTransforms(world).unwrap();
    const view = extractWorldViewToKernel(world, { width: 64, height: 64 });
    expect(view.skylight).toEqual({
      skyColor: [0, 0, 0],
      groundColor: [0, 0, 0],
      intensity: 0,
    });
    expect(view.lights).toHaveLength(3);

    const dir = view.lights.find((l) => l.kind === 'directional');
    expect(dir?.lightingChannels).toBe(0x8000_0000);

    const pt = view.lights.find((l) => l.kind === 'point');
    expect(pt?.lightingChannels).toBe(2);
    expect(pt?.sourceRadius).toBeCloseTo(0.05, 5);
    expect(pt?.sourceHalfAxis?.[0]).toBeCloseTo(-0.7, 4);
    expect(pt?.sourceHalfAxis?.[1]).toBeCloseTo(0, 4);
    expect(pt?.sourceHalfAxis?.[2]).toBeCloseTo(0, 4);

    const spot = view.lights.find((l) => l.kind === 'spot');
    expect(spot?.lightingChannels).toBe(0);
    expect(spot?.sourceRadius).toBeCloseTo(0.03, 5);
    expect(spot?.sourceHalfAxis?.[0]).toBeCloseTo(0, 4);
    expect(spot?.sourceHalfAxis?.[1]).toBeCloseTo(-0.6, 4);
    expect(spot?.sourceHalfAxis?.[2]).toBeCloseTo(0, 4);
  });

  it('preserves NaN-range inverted 32-bit lightingChannel masks losslessly in draw params', () => {
    // ~0x80000000 = 0x7fffffff (IEEE-754 qNaN) and ~1 = 0xfffffffe (IEEE-754 qNaN).
    for (const mask of [0x8000_0000, 1, 2, 0]) {
      const inv = ~(mask >>> 0) >>> 0;
      const params = new Float32Array(8);
      new Uint32Array(params.buffer, params.byteOffset, 8)[5] = inv;

      const writer = new SceneDeltaWriter(1024);
      writer.reset(1, 1, 0, 0);
      writer.setDrawParamRows([{ objectId: 1 as RenderObjectId, params }]);
      const encoded = writer.finish();
      const dv = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
      // Header (64) + op header (8) + objectId (4) + 5 floats (20) = offset 96 for params1.y.
      expect(dv.getUint32(64 + 8 + 4 + 5 * 4, true)).toBe(inv);
    }
  });
});
