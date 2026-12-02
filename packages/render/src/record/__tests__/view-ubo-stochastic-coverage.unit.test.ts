import { mat4, vec3 } from '@forgeax/engine-math';
import type { Buffer, RhiQueue } from '@forgeax/engine-rhi';
import { describe, expect, it } from 'vitest';
import type { Antialias } from '../../components/camera';
import type { CameraSnapshot } from '../../render-contract';
import { createTemporalView } from '../../temporal/view';
import { writeViewUbo } from '../view-ubo';

// View.surfaceMipBias: x mip bias, y hashed-alpha frame rotation, z temporal
// hashing flag. The one View payload feeds Forward color, the depth prepass,
// the Deferred G-buffer and the temporal coverage pass alike.
const ROTATION = 349;
const TEMPORAL = 350;

function camera(antialias: Antialias): CameraSnapshot {
  return {
    entityKey: 1,
    historyVersion: 0,
    position: vec3.create(0, 0, 3),
    world: mat4.identity(mat4.create()),
    fov: Math.PI / 3,
    aspect: 1,
    near: 0.1,
    far: 100,
    projection: 'perspective',
    orthoLeft: -1,
    orthoRight: 1,
    orthoBottom: -1,
    orthoTop: 1,
    tonemap: 'none',
    exposure: 1,
    whitePoint: 4,
    antialias,
    bloom: 'off',
    bloomThreshold: 1,
    bloomIntensity: 1,
    bloomSmoothWidth: 0.01,
    bloomRadius: 0,
    clearColor: [0, 0, 0, 1],
    motionBlur: { shutterAngle: 180, maxRadiusPixels: 16, sampleCount: 8, targetFps: 60 },
  };
}

function upload(antialias: Antialias, frameIndex: number, sceneCapture = false): Float32Array {
  let uploaded = new Float32Array();
  const queue = {
    writeBuffer: (_buffer: Buffer, offset: number, data: ArrayBufferView) => {
      if (offset === 0)
        uploaded = new Float32Array(
          data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
        );
      return { ok: true, value: undefined } as const;
    },
  } as unknown as RhiQueue;
  const view = createTemporalView({ antialias, width: 64, height: 32, frameIndex });
  writeViewUbo(
    queue,
    {} as Buffer,
    camera(antialias),
    {
      kind: 'directional',
      direction: vec3.create(0, -1, 0),
      color: vec3.create(1, 1, 1),
      intensity: 1,
      contactShadowLength: 0,
    },
    { point: [], spot: [], pointShadow: [] } as never,
    [],
    view,
    undefined,
    undefined,
    undefined,
    undefined,
    sceneCapture,
    undefined,
    { width: 64, height: 32 },
  );
  return uploaded;
}

const FRAMES = Array.from({ length: 24 }, (_, i) => 1000 + i);

describe('hashed alpha temporal sample in the View', () => {
  for (const antialias of ['taa', 'tsr'] as const) {
    it(`${antialias}: selects temporal hashing and rotates the threshold every frame`, () => {
      const rotations = FRAMES.map((frame) => upload(antialias, frame)[ROTATION] ?? Number.NaN);
      for (const rotation of rotations) {
        expect(rotation).toBeGreaterThanOrEqual(0);
        expect(rotation).toBeLessThan(1);
      }
      // Unlike the jitter sequence (8 TAA / 11 TSR phases), the rotation never
      // repeats inside the window, so a held pixel sees new thresholds.
      expect(new Set(rotations).size).toBe(FRAMES.length);
      // Low discrepancy: any eight consecutive rotations leave no circular gap
      // above 0.2 (golden-ratio steps: at most 0.146; iid samples: about 0.34).
      for (let start = 0; start + 8 <= rotations.length; start++) {
        const window = rotations.slice(start, start + 8).sort((a, b) => a - b);
        let gap = 1 - (window[7] ?? 0) + (window[0] ?? 0);
        for (let i = 1; i < 8; i++) gap = Math.max(gap, (window[i] ?? 0) - (window[i - 1] ?? 0));
        expect(gap).toBeLessThan(0.2);
      }
      for (const frame of FRAMES) expect(upload(antialias, frame)[TEMPORAL]).toBe(1);
    });
  }

  it('keeps the rotation exact at large frame indices', () => {
    const late = [2 ** 30, 2 ** 30 + 1, 2 ** 30 + 2].map((frame) => upload('tsr', frame)[ROTATION]);
    expect(new Set(late).size).toBe(3);
  });

  for (const antialias of ['none', 'fxaa', 'msaa', 'smaa'] as const) {
    it(`${antialias}: keeps a fixed hash`, () => {
      for (const frame of FRAMES) {
        const payload = upload(antialias, frame);
        expect([payload[ROTATION], payload[TEMPORAL], payload[351]]).toEqual([0, 0, 0]);
      }
    });
  }

  it('keeps a scene capture fixed: no temporal filter integrates it', () => {
    for (const frame of FRAMES) {
      const payload = upload('tsr', frame, true);
      expect([payload[ROTATION], payload[TEMPORAL]]).toEqual([0, 0]);
    }
  });
});
