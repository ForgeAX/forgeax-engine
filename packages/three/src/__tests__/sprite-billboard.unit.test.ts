import { computeSpriteBillboardMatrix } from '@forgeax/engine-render-kernel';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';

describe('Three.js world-space Sprite billboard matrix (D46 3D compatibility)', () => {
  it('matches upstream Three.js world-space Sprite raycast projection and UV picking without native 2D sprite routes', () => {
    let hits = 0;
    let misses = 0;
    let maxUvError = 0;

    const cameras = [
      new THREE.PerspectiveCamera(65, 1, 0.1, 100),
      new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 100),
    ];

    for (const camera of cameras) {
      for (const sizeAttenuation of [true, false]) {
        for (const angle of [0, 0.73]) {
          for (const [ax, ay] of [
            [0.5, 0.5],
            [0.15, 0.85],
          ] as const) {
            camera.position.set(3, 2, 7);
            camera.lookAt(0, 0, 0);
            camera.updateMatrixWorld(true);

            const material = new THREE.SpriteMaterial({
              rotation: angle,
              sizeAttenuation,
            });
            const sprite = new THREE.Sprite(material);
            sprite.center.set(ax, ay);
            sprite.scale.set(0.34, 0.22, 1);
            sprite.position.set(0.25, 0.4, -1);
            sprite.updateMatrixWorld(true);

            const out = new Float64Array(16);
            computeSpriteBillboardMatrix(
              sprite.matrixWorld.elements,
              ax,
              ay,
              angle,
              sizeAttenuation,
              camera.matrixWorld.elements,
              'isOrthographicCamera' in camera && camera.isOrthographicCamera === true,
              out,
            );

            const mat4 = new THREE.Matrix4().fromArray(out);
            const raycaster = new THREE.Raycaster();
            for (const [u, v] of [
              [0.14, 0.27],
              [0.82, 0.61],
              [1.08, 0.38],
            ] as const) {
              const world = new THREE.Vector3(u - 0.5, v - 0.5, 0).applyMatrix4(mat4);
              const ndc = world.clone().project(camera);
              expect(Math.abs(ndc.x)).toBeLessThan(1);
              expect(Math.abs(ndc.y)).toBeLessThan(1);

              raycaster.setFromCamera(new THREE.Vector2(ndc.x, ndc.y), camera);
              const intersections = raycaster.intersectObject(sprite, false);
              if (u > 1) {
                expect(intersections).toHaveLength(0);
                misses += 1;
                continue;
              }
              expect(intersections).toHaveLength(1);
              const hit = intersections[0];
              expect(hit).toBeDefined();
              expect(hit?.point.distanceTo(world)).toBeLessThan(1e-9);
              const uvError =
                hit?.uv?.distanceTo(new THREE.Vector2(u, v)) ?? Number.POSITIVE_INFINITY;
              expect(uvError).toBeLessThan(1e-9);
              maxUvError = Math.max(maxUvError, uvError);
              hits += 1;
            }
            material.dispose();
          }
        }
      }
    }

    expect(hits).toBe(32);
    expect(misses).toBe(16);
    expect(maxUvError).toBeLessThan(1e-9);
  });
});
