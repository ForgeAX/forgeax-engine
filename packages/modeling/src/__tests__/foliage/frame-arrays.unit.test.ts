import { describe, expect, it } from 'vitest';
import {
  generatePhyllotaxisFrames,
  generatePolylineFrames,
  type PlacementFrame,
  placementFrameToMat4,
  placementFrameToTrs,
} from '../../foliage';

function assertRightHandedOrthonormalFrame(frame: PlacementFrame): void {
  const [tx, ty, tz] = frame.tangent;
  const [nx, ny, nz] = frame.normal;
  const [bx, by, bz] = frame.binormal;
  expect(Math.hypot(tx, ty, tz)).toBeCloseTo(1, 5);
  expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 5);
  expect(Math.hypot(bx, by, bz)).toBeCloseTo(1, 5);
  expect(Math.abs(tx * nx + ty * ny + tz * nz)).toBeLessThan(1e-5);
  expect(Math.abs(tx * bx + ty * by + tz * bz)).toBeLessThan(1e-5);
  expect(Math.abs(nx * bx + ny * by + nz * bz)).toBeLessThan(1e-5);
  // Right-handed: cross(tangent, normal) === binormal.
  expect(ty * nz - tz * ny).toBeCloseTo(bx, 5);
  expect(tz * nx - tx * nz).toBeCloseTo(by, 5);
  expect(tx * ny - ty * nx).toBeCloseTo(bz, 5);
}

function mat4UpperDet(m: Float32Array): number {
  const at = (i: number) => m[i] ?? 0;
  return (
    at(0) * (at(5) * at(10) - at(6) * at(9)) -
    at(4) * (at(1) * at(10) - at(2) * at(9)) +
    at(8) * (at(1) * at(6) - at(2) * at(5))
  );
}

describe('frame-arrays parametric placement-frame generators', () => {
  describe('generatePhyllotaxisFrames', () => {
    it('generates deterministic golden-angle frames with parametric radius, height, pitch, and scale', () => {
      const opts = {
        count: 16,
        radiusFn: (t: number) => 0.2 + 0.8 * t,
        heightFn: (t: number) => t * 2.0,
        pitchFn: (t: number) => 0.1 + t * 1.1,
        scaleFn: (t: number) => 1.5 - 0.5 * t,
        baseAngle: 0.3,
        jitter: 0.05,
        seed: 77,
        origin: [1, 2, -1] as const,
      };
      const a = generatePhyllotaxisFrames(opts).unwrap();
      const b = generatePhyllotaxisFrames(opts).unwrap();
      expect(a).toEqual(b);
      expect(a).toHaveLength(16);

      for (let i = 0; i < a.length; i++) {
        const frame = a[i];
        if (frame === undefined) continue;
        assertRightHandedOrthonormalFrame(frame);
        expect(frame.index).toBe(i);
        expect(frame.side).toBe(0);
        expect(frame.t).toBeCloseTo(i / 15, 6);
        expect(frame.position[1]).toBeCloseTo(2 + frame.t * 2, 5);
        expect(frame.scale).toBeCloseTo(1.5 - 0.5 * frame.t, 5);
        const r = Math.hypot(frame.position[0] - 1, frame.position[2] + 1);
        expect(r).toBeCloseTo(0.2 + 0.8 * frame.t, 5);
      }

      // Count 0 returns empty array cleanly.
      expect(generatePhyllotaxisFrames({ count: 0 }).unwrap()).toEqual([]);
    });

    it('supports discrete whorl rings with whorlSize', () => {
      const frames = generatePhyllotaxisFrames({
        count: 12,
        mode: 'whorl',
        whorlSize: 4,
        radiusFn: () => 1.0,
        heightFn: (t) => t * 3.0,
        pitchFn: () => Math.PI * 0.5,
      }).unwrap();
      expect(frames).toHaveLength(12);
      // First 4 frames lie in ring 0 (y = 0) at 90-degree intervals.
      for (let i = 0; i < 4; i++) {
        const f = frames[i];
        if (f === undefined) continue;
        assertRightHandedOrthonormalFrame(f);
        expect(f.position[1]).toBeCloseTo(0, 5);
        expect(f.normal[1]).toBeCloseTo(1, 5);
      }
      // Last 4 frames lie in ring 2 (y = 3).
      for (let i = 8; i < 12; i++) {
        expect(frames[i]?.position[1]).toBeCloseTo(3, 5);
      }
    });

    it('validates invalid options and callback return values', () => {
      expect(generatePhyllotaxisFrames({ count: -1 }).ok).toBe(false);
      expect(generatePhyllotaxisFrames({ count: 4, mode: 'whorl', whorlSize: 0 }).ok).toBe(false);
      expect(generatePhyllotaxisFrames({ count: 4, jitter: -0.1 }).ok).toBe(false);
      expect(generatePhyllotaxisFrames({ count: 4, scaleFn: () => 0 }).ok).toBe(false);
      expect(generatePhyllotaxisFrames({ count: 4, radiusFn: () => Number.NaN }).ok).toBe(false);
    });
  });

  describe('generatePolylineFrames', () => {
    const curve: readonly (readonly [number, number, number])[] = [
      [0, 0, 0],
      [0, 1, 0.5],
      [0, 1.5, 1.5],
      [0, 1.2, 2.5],
    ];

    it('samples parallel-transport frames along a 3D polyline without twisting singularities', () => {
      const frames = generatePolylineFrames(curve, {
        count: 8,
        startRatio: 0.1,
        endRatio: 0.9,
        pitchFn: (t) => 0.15 * t,
        scaleFn: (t) => 0.5 + 0.5 * t,
        upHint: [0, 1, 0],
      }).unwrap();
      expect(frames).toHaveLength(8);
      for (let i = 0; i < frames.length; i++) {
        const f = frames[i];
        if (f === undefined) continue;
        assertRightHandedOrthonormalFrame(f);
        expect(f.side).toBe(0);
        expect(f.index).toBe(i);
        expect(f.t).toBeGreaterThanOrEqual(0.1 - 1e-6);
        expect(f.t).toBeLessThanOrEqual(0.9 + 1e-6);
      }
    });

    it('emits mirrored right-handed bilateral pairs (-1 / +1) at each station', () => {
      const straight: readonly (readonly [number, number, number])[] = [
        [0, 0, 0],
        [0, 0, 4],
      ];
      const frames = generatePolylineFrames(straight, {
        count: 5,
        bilateral: true,
        yawFn: () => Math.PI / 3,
        rollFn: () => 0.2,
        scaleFn: (t) => 1 - 0.5 * t,
        upHint: [0, 1, 0],
      }).unwrap();
      expect(frames).toHaveLength(10);

      for (let s = 0; s < 5; s++) {
        const left = frames[s * 2];
        const right = frames[s * 2 + 1];
        if (left === undefined || right === undefined) continue;
        assertRightHandedOrthonormalFrame(left);
        assertRightHandedOrthonormalFrame(right);
        expect(left.side).toBe(-1);
        expect(right.side).toBe(1);
        expect(left.position).toEqual(right.position);
        expect(left.scale).toBeCloseTo(right.scale, 6);
        // Mirrored X tangent components and matching Z forward components.
        expect(left.tangent[0]).toBeCloseTo(-right.tangent[0], 5);
        expect(left.tangent[2]).toBeCloseTo(right.tangent[2], 5);
      }
    });

    it('validates invalid polyline inputs and options', () => {
      expect(generatePolylineFrames([[0, 0, 0]], { count: 4 }).ok).toBe(false);
      expect(
        generatePolylineFrames(
          [
            [0, 0, 0],
            [0, 0, 0],
          ],
          { count: 4 },
        ).ok,
      ).toBe(false);
      expect(generatePolylineFrames(curve, { count: 4, startRatio: 0.8, endRatio: 0.2 }).ok).toBe(
        false,
      );
      expect(generatePolylineFrames(curve, { count: 4, upHint: [0, 0, 0] }).ok).toBe(false);
      expect(generatePolylineFrames(curve, { count: 4, scaleFn: () => -1 }).ok).toBe(false);
    });
  });

  describe('placementFrameToMat4 & placementFrameToTrs', () => {
    it('multiplies frame.scale by options.scale, preserves det > 0, and supports rollRad & upHint', () => {
      const frames = generatePhyllotaxisFrames({
        count: 4,
        pitchFn: (t) => t * Math.PI * 0.5,
        scaleFn: () => 2.0,
      }).unwrap();

      for (const frame of frames) {
        for (const alignAxis of ['y', 'z'] as const) {
          const mat = placementFrameToMat4(frame, {
            scale: [1, 1.5, 2],
            alignAxis,
            rollRad: 0.4,
            upHint: [0, 1, 0],
          });
          expect(mat).toHaveLength(16);
          // Expected det = (2*1) * (2*1.5) * (2*2) = 24.
          expect(mat4UpperDet(mat)).toBeCloseTo(24, 3);
          expect(mat[12]).toBeCloseTo(frame.position[0], 5);
          expect(mat[13]).toBeCloseTo(frame.position[1], 5);
          expect(mat[14]).toBeCloseTo(frame.position[2], 5);

          const trs = placementFrameToTrs(frame, {
            scale: 1.5,
            alignAxis,
            rollRad: 0.4,
            upHint: [0, 1, 0],
          });
          expect(trs.scale).toEqual([3, 3, 3]);
          expect(Math.hypot(...trs.rotation)).toBeCloseTo(1, 5);
        }
      }
    });
  });
});
