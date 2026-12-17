import { describe, expect, it } from 'vitest';
import { pickTriangle } from '../picking/pick-triangle';
import {
  middleRingHeight,
  posedTwist,
  TWIST_EXTENT,
  TWIST_RADIUS,
  TWIST_SIZE,
  twistScene,
} from './skin-dual-quaternion.fixture';

/** A regular 32-gon of radius r spans between 2r cos(π/32) and 2r along any axis. */
const POLYGON = Math.cos(Math.PI / 32);

describe('dual-quaternion skinning on the CPU', () => {
  it.each([
    30, 90, 120, 150, 180,
  ])('keeps the twisted middle ring at radius r at %i degrees', (deg) => {
    const theta = (deg * Math.PI) / 180;
    const linear = twistScene(false);
    const dual = twistScene(true);
    linear.pose(theta);
    dual.pose(theta);
    const collapsed = 2 * TWIST_RADIUS * Math.abs(Math.cos(theta / 2));
    expect(middleRingHeight(linear)).toBeLessThanOrEqual(collapsed + 1e-6);
    expect(middleRingHeight(linear)).toBeGreaterThanOrEqual(collapsed * POLYGON - 1e-6);
    expect(middleRingHeight(dual)).toBeGreaterThanOrEqual(0.99 * 2 * TWIST_RADIUS);
    expect(middleRingHeight(dual)).toBeLessThanOrEqual(2 * TWIST_RADIUS + 1e-6);
  });

  it('picks the dual-quaternion surface where the linear surface has collapsed', () => {
    const y = 0.22;
    const screenX = TWIST_SIZE / 2;
    const screenY = ((TWIST_EXTENT - y) / (2 * TWIST_EXTENT)) * TWIST_SIZE;
    const linear = twistScene(false);
    const dual = twistScene(true);
    linear.pose((2 * Math.PI) / 3);
    dual.pose((2 * Math.PI) / 3);
    expect(
      pickTriangle(dual.world, dual.camera, screenX, screenY, TWIST_SIZE, TWIST_SIZE).status,
    ).toBe('hit');
    expect(
      pickTriangle(linear.world, linear.camera, screenX, screenY, TWIST_SIZE, TWIST_SIZE).status,
    ).toBe('miss');
  });

  it('keeps every twisted vertex inside the published rest bounds', () => {
    const scene = twistScene(true);
    const aabb = scene.mesh.aabb as Float32Array;
    for (const deg of [45, 120, 180, 270]) {
      scene.pose((deg * Math.PI) / 180);
      const posed = posedTwist(scene);
      for (let i = 0; i < posed.length; i++) {
        const axis = i % 3;
        expect(posed[i]).toBeGreaterThanOrEqual((aabb[axis] as number) - 1e-5);
        expect(posed[i]).toBeLessThanOrEqual((aabb[axis + 3] as number) + 1e-5);
      }
    }
  });

  it('blends linearly when a joint has non-uniform scale', () => {
    const linear = twistScene(false);
    const dual = twistScene(true);
    linear.pose(1.2, [1, 1.5, 1]);
    dual.pose(1.2, [1, 1.5, 1]);
    expect(Array.from(posedTwist(dual))).toEqual(Array.from(posedTwist(linear)));
  });
});
