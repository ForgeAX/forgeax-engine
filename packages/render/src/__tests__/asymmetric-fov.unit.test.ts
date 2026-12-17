import { mat4 } from '@forgeax/engine-math';
import { describe, expect, it } from 'vitest';
import {
  type AsymmetricFovTangents,
  asymmetricPerspectiveReverseZ,
  cameraLensProjection,
} from '../camera-projection';
import {
  CAMERA_PROJECTION_ASYMMETRIC_FOV,
  CameraError,
  cameraProjectionFromF32,
} from '../components/camera';

function projectPoint(m: Float32Array, x: number, y: number, z: number): [number, number, number] {
  const cx = (m[0] ?? 0) * x + (m[4] ?? 0) * y + (m[8] ?? 0) * z + (m[12] ?? 0);
  const cy = (m[1] ?? 0) * x + (m[5] ?? 0) * y + (m[9] ?? 0) * z + (m[13] ?? 0);
  const cz = (m[2] ?? 0) * x + (m[6] ?? 0) * y + (m[10] ?? 0) * z + (m[14] ?? 0);
  const cw = (m[3] ?? 0) * x + (m[7] ?? 0) * y + (m[11] ?? 0) * z + (m[15] ?? 0);
  return [cx / cw, cy / cw, cz / cw];
}

describe('asymmetricPerspectiveReverseZ (OpenXR XrFovf)', () => {
  it('maps all 8 corners of a strongly asymmetric frustum into WebGPU reverse-Z NDC [-1,1]x[-1,1]x[0,1]', () => {
    const fov: AsymmetricFovTangents = {
      tanLeft: -0.95,
      tanRight: 0.62,
      tanUp: 0.84,
      tanDown: -0.71,
    };
    const near = 0.1;
    const far = 100;
    const m = asymmetricPerspectiveReverseZ(mat4.create(), fov, near, far);

    const corners: readonly [number, number, number, number, number, number][] = [
      // [x, y, z, expectedNdcX, expectedNdcY, expectedNdcZ]
      [fov.tanLeft * near, fov.tanDown * near, -near, -1, -1, 1],
      [fov.tanRight * near, fov.tanDown * near, -near, 1, -1, 1],
      [fov.tanLeft * near, fov.tanUp * near, -near, -1, 1, 1],
      [fov.tanRight * near, fov.tanUp * near, -near, 1, 1, 1],
      [fov.tanLeft * far, fov.tanDown * far, -far, -1, -1, 0],
      [fov.tanRight * far, fov.tanDown * far, -far, 1, -1, 0],
      [fov.tanLeft * far, fov.tanUp * far, -far, -1, 1, 0],
      [fov.tanRight * far, fov.tanUp * far, -far, 1, 1, 0],
    ];

    for (const [x, y, z, ex, ey, ez] of corners) {
      const [nx, ny, nz] = projectPoint(m, x, y, z);
      expect(nx).toBeCloseTo(ex, 5);
      expect(ny).toBeCloseTo(ey, 5);
      expect(nz).toBeCloseTo(ez, 5);
    }
  });

  it('matches mat4.perspectiveReverseZ exactly when tangents are symmetric', () => {
    const fovY = Math.PI / 2;
    const aspect = 1.25;
    const near = 0.05;
    const far = 500;
    const t = Math.tan(fovY / 2);
    const r = t * aspect;

    const sym = mat4.perspectiveReverseZ(mat4.create(), fovY, aspect, near, far);
    const asym = asymmetricPerspectiveReverseZ(
      mat4.create(),
      { tanLeft: -r, tanRight: r, tanUp: t, tanDown: -t },
      near,
      far,
    );

    for (let i = 0; i < 16; i++) {
      expect(asym[i]).toBeCloseTo(sym[i] ?? 0, 5);
    }
  });

  it('supports infinite reverse-Z far plane (near -> 1, z -> -inf -> 0)', () => {
    const m = asymmetricPerspectiveReverseZ(
      mat4.create(),
      { tanLeft: -0.8, tanRight: 0.7, tanUp: 0.75, tanDown: -0.75 },
      0.1,
      Number.POSITIVE_INFINITY,
    );
    expect(m[10]).toBe(0);
    expect(m[14]).toBeCloseTo(0.1, 6);
    const [, , zNear] = projectPoint(m, 0, 0, -0.1);
    const [, , zFar] = projectPoint(m, 0, 0, -10000);
    expect(zNear).toBeCloseTo(1, 6);
    expect(zFar).toBeCloseTo(0.00001, 6);
  });

  it('routes through cameraLensProjection and cameraProjectionFromF32', () => {
    expect(cameraProjectionFromF32(CAMERA_PROJECTION_ASYMMETRIC_FOV)).toBe('asymmetric-fov');
    const direct = asymmetricPerspectiveReverseZ(
      mat4.create(),
      { tanLeft: -0.9, tanRight: 0.65, tanUp: 0.8, tanDown: -0.75 },
      0.1,
      200,
    );
    const viaLens = cameraLensProjection(
      {
        projection: 'asymmetric-fov',
        asymmetricFov: { tanLeft: -0.9, tanRight: 0.65, tanUp: 0.8, tanDown: -0.75 },
        fov: Math.PI / 2,
        aspect: 1,
        near: 0.1,
        far: 200,
        orthoLeft: -1,
        orthoRight: 1,
        orthoTop: 1,
        orthoBottom: -1,
      },
      mat4.create(),
    );
    for (let i = 0; i < 16; i++) {
      expect(viaLens[i]).toBeCloseTo(direct[i] ?? 0, 6);
    }
  });

  it('rejects inverted tangents or invalid clip bounds with structured CameraError', () => {
    expect(() =>
      asymmetricPerspectiveReverseZ(
        mat4.create(),
        { tanLeft: 0.5, tanRight: -0.5, tanUp: 0.8, tanDown: -0.8 },
        0.1,
        100,
      ),
    ).toThrow(CameraError);
    expect(() =>
      asymmetricPerspectiveReverseZ(
        mat4.create(),
        { tanLeft: -0.5, tanRight: 0.5, tanUp: 0.8, tanDown: -0.8 },
        0,
        100,
      ),
    ).toThrow(CameraError);
  });
});
