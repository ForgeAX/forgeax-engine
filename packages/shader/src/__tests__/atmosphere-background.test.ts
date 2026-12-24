import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const source = (file: string) =>
  readFileSync(fileURLToPath(new URL(`../${file}.wgsl`, import.meta.url)), 'utf8');

describe('physical atmosphere background ray and disc', () => {
  it('shares the world ray with aerial perspective and evaluates the disc along that ray', () => {
    const background = source('atmosphere-background');
    expect(background).toContain('atmosphere_camera_ray(view.inverseViewProj,');
    expect(background).toContain('view_atmosphere_ue5(view.atmosphereControl)');
    expect(background).not.toMatch(/\w+\(view[,)]/);
    expect(background).toContain('dot(ray.direction,sun)');
    expect(background).toContain(
      'atmosphere_solar_transmittance(view.atmosphere,origin,ray.direction',
    );
    const coordinates = source('atmosphere-coordinates');
    expect(coordinates).toContain('v.inverseViewProj');
    expect(coordinates).toContain('temporalProjection.z');
    expect(coordinates).toContain('atmosphere_camera_ray(v.inverseViewProj,');
    expect(source('atmosphere-sampling')).toContain('atmosphere_view_ray');
  });

  it('adds finite-solid-angle Sun radiance only in the background, excluding cube and IBL integration', () => {
    const background = source('atmosphere-background');
    expect(background).toContain('let radius=view.atmosphereControl.y;');
    expect(background).toContain('if radius>0.0');
    expect(background).toContain('solidAngle');
    // The disc radiance uses UE 5.8.1 physical solid-angle radiance bounded for FP16 HDR finiteness.
    expect(background).toContain('const SUN_DISC_HDR_MAX : f32 = 65000.0;');
    expect(background).toContain('view.lightColor/max(solidAngle,1e-12)');
    for (const file of ['atmosphere-cubemap', 'atmosphere-ibl']) {
      const integration = source(file);
      expect(integration).not.toContain('solidAngle');
      expect(integration).not.toContain('atmosphereControl.y');
    }
  });

  it('reconstructs perspective rays homogeneously without dividing by near4.w under oblique near-plane clipping', () => {
    const coordinates = source('atmosphere-coordinates');
    expect(coordinates).toContain('normalize(far4.xyz-cameraPos*far4.w)');

    // Construct a reverse-Z perspective projection with Lengyel oblique near-plane clipping
    // (planar mirror y = 0, mirrored camera at (0, -2, 6) looking horizontally at (0, -2, 0)).
    // The mirror plane y = 0 crosses the middle of the viewport: rays pointing downward
    // (ndcY < 0) never intersect y = 0 in front of the mirrored camera, so inverseViewProj *
    // (ndc, 1, 1) has near4.w crossing 0 -> negative! Before the homogeneous fix, dividing by
    // near4.w flipped downward rays upside-down into the upper sky and smeared the sun disc.
    const camPos = [0, -2, 6] as const;
    const f = 1 / Math.tan((50 * Math.PI) / 360);
    const aspect = 16 / 9;
    const near = 0.1;
    // Reverse-Z infinite perspective (column-major)
    const proj = [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 0, -1, 0, 0, near, 0];
    // Horizontal view matrix: camera at (0, -2, 6) looking along -Z (toward (0, -2, 0))
    const view = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -camPos[0], -camPos[1], -camPos[2], 1];
    // Mirror plane y = 0 in view space: y_world = y_view - 2 = 0 -> (0, 1, 0, -2)
    // (dot(planeV, p_view) > 0 for points above the mirror plane y > 0)
    const planeV = [0, 1, 0, -2];
    // Lengyel oblique near-plane replacement for reverse-Z (z_ndc = 1 on plane, 0 at infinity):
    // Row 2 = c * scale + row 3 where q is the far-corner point mapped onto the plane.
    const sgn = (x: number) => (x > 0 ? 1 : x < 0 ? -1 : 0);
    const qx = sgn(planeV[0]) / proj[0];
    const qy = sgn(planeV[1]) / proj[5];
    const qz = -1;
    const qw = 1 / near;
    const qDotC = planeV[0] * qx + planeV[1] * qy + planeV[2] * qz + planeV[3] * qw;
    const scale = 1 / qDotC;
    const obliqueProj = [...proj];
    // Reverse-Z: clip.z = -c·p_view * scale + clip.w => z_ndc = 1 when c·p_view = 0.
    obliqueProj[2] = -planeV[0] * scale + proj[3];
    obliqueProj[6] = -planeV[1] * scale + proj[7];
    obliqueProj[10] = -planeV[2] * scale + proj[11];
    obliqueProj[14] = -planeV[3] * scale + proj[15];

    const mul4 = (a: number[], b: number[]) => {
      const out = new Array<number>(16).fill(0);
      for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
          let s = 0;
          for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
          out[c * 4 + r] = s;
        }
      }
      return out;
    };
    const inv4 = (m: number[]) => {
      // Gauss-Jordan 4x4 inverse (column-major)
      const a = Array.from({ length: 4 }, (_, r) => [
        m[0 * 4 + r],
        m[1 * 4 + r],
        m[2 * 4 + r],
        m[3 * 4 + r],
        r === 0 ? 1 : 0,
        r === 1 ? 1 : 0,
        r === 2 ? 1 : 0,
        r === 3 ? 1 : 0,
      ]);
      for (let i = 0; i < 4; i++) {
        let pivot = i;
        for (let r = i + 1; r < 4; r++) if (Math.abs(a[r][i]) > Math.abs(a[pivot][i])) pivot = r;
        [a[i], a[pivot]] = [a[pivot], a[i]];
        const div = a[i][i];
        for (let c = 0; c < 8; c++) a[i][c] /= div;
        for (let r = 0; r < 4; r++) {
          if (r === i) continue;
          const factor = a[r][i];
          for (let c = 0; c < 8; c++) a[r][c] -= factor * a[i][c];
        }
      }
      const out = new Array<number>(16);
      for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) out[c * 4 + r] = a[r][c + 4];
      return out;
    };
    const mulVec = (m: number[], v: readonly [number, number, number, number]) => [
      m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12] * v[3],
      m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13] * v[3],
      m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14] * v[3],
      m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15] * v[3],
    ];

    const invVp = inv4(mul4(obliqueProj, view));
    const standardInvVp = inv4(mul4(proj, view));

    let sawNearSignFlip = false;
    let prevDirY = Number.POSITIVE_INFINITY;
    for (let i = 0; i <= 10; i++) {
      const vCoord = 0.05 + (i / 10) * 0.9;
      const ndcY = 1 - vCoord * 2;
      const near4 = mulVec(invVp, [0, ndcY, 1, 1]);
      if (near4[3] < 0) sawNearSignFlip = true;
      const far4 = mulVec(invVp, [0, ndcY, 0, 1]);
      const dx = far4[0] - camPos[0] * far4[3];
      const dy = far4[1] - camPos[1] * far4[3];
      const dz = far4[2] - camPos[2] * far4[3];
      const len = Math.hypot(dx, dy, dz);
      const dir = [dx / len, dy / len, dz / len];

      // Compare against unclipped perspective camera ray — direction must match exactly!
      const refFar = mulVec(standardInvVp, [0, ndcY, 0, 1]);
      const rdx = refFar[0] - camPos[0] * refFar[3];
      const rdy = refFar[1] - camPos[1] * refFar[3];
      const rdz = refFar[2] - camPos[2] * refFar[3];
      const rlen = Math.hypot(rdx, rdy, rdz);
      expect(dir[0]).toBeCloseTo(rdx / rlen, 5);
      expect(dir[1]).toBeCloseTo(rdy / rlen, 5);
      expect(dir[2]).toBeCloseTo(rdz / rlen, 5);
      expect(dir[1]).toBeLessThan(prevDirY);
      prevDirY = dir[1];
    }
    expect(sawNearSignFlip).toBe(true);
  });
});
