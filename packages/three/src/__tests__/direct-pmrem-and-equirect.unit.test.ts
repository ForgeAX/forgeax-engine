import { halfToFloat32, prefilterEnvironmentCubemapRgb32f } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { bakeEquirectCubemapPayload } from '../direct/direct-texture-packing';

function mipHalfOffset(faceSize: number, mip: number): number {
  let off = 0;
  for (let m = 0; m < mip; m++) {
    const s = Math.max(1, faceSize >> m);
    off += 6 * s * s * 4;
  }
  return off;
}

describe('PMREM solid-angle rough mips and bilinear equirectangular bake', () => {
  it('produces rotationally symmetric, blotch-free rough GGX mips matching diffuse irradiance at r=1', () => {
    const dim = 128;
    const base = new Float32Array(6 * dim * dim * 3);
    const inv = 2 / dim;
    for (let face = 0; face < 6; face++) {
      for (let y = 0; y < dim; y++) {
        const v = (y + 0.5) * inv - 1;
        for (let x = 0; x < dim; x++) {
          const u = (x + 0.5) * inv - 1;
          let dx = 0;
          let dy = 0;
          let dz = 0;
          if (face === 0) {
            dx = 1;
            dy = -v;
            dz = -u;
          } else if (face === 1) {
            dx = -1;
            dy = -v;
            dz = u;
          } else if (face === 2) {
            dx = u;
            dy = 1;
            dz = v;
          } else if (face === 3) {
            dx = u;
            dy = -1;
            dz = -v;
          } else if (face === 4) {
            dx = u;
            dy = -v;
            dz = 1;
          } else {
            dx = -u;
            dy = -v;
            dz = -1;
          }
          const ny = dy / Math.hypot(dx, dy, dz);
          const r = ny > 0 ? 1.4 + 1.4 * ny : 0.25 - 0.17 * -ny;
          const g = ny > 0 ? 1.5 + 0.9 * ny : 0.23 - 0.16 * -ny;
          const b = ny > 0 ? 1.9 : 0.22 - 0.16 * -ny;
          const idx = (face * dim * dim + y * dim + x) * 3;
          base[idx] = r;
          base[idx + 1] = g;
          base[idx + 2] = b;
        }
      }
    }

    const res = prefilterEnvironmentCubemapRgb32f(base, dim);
    const u16 = new Uint16Array(res.data.buffer, res.data.byteOffset, res.data.byteLength >>> 1);
    const rough1Mip = res.mipCount - 2; // mip 4 (8x8, r=1.0)
    const irrMip = res.mipCount - 1; // mip 5 (4x4, diffuse irradiance)

    // Azimuthally symmetric input must yield identical values across all 4 horizon faces (+X, -X, +Z, -Z)
    for (const mip of [rough1Mip - 1, rough1Mip]) {
      const s = dim >> mip;
      const off = mipHalfOffset(dim, mip);
      const refFace = 0;
      for (const cmpFace of [1, 4, 5]) {
        let maxDelta = 0;
        for (let i = 0; i < s * s; i++) {
          for (let c = 0; c < 3; c++) {
            const a = halfToFloat32(u16[off + (refFace * s * s + i) * 4 + c] ?? 0);
            const b = halfToFloat32(u16[off + (cmpFace * s * s + i) * 4 + c] ?? 0);
            maxDelta = Math.max(maxDelta, Math.abs(a - b));
          }
        }
        expect(maxDelta).toBeLessThan(0.015);
      }
    }

    // At r=1.0 (mip 4), solid-angle GGX equals cosine-weighted irradiance (mip 5) at the same +Y pole average
    const avgFace = (mip: number, face: number): number => {
      const s = dim >> mip;
      const off = mipHalfOffset(dim, mip) + face * s * s * 4;
      let sum = 0;
      for (let i = 0; i < s * s; i++) sum += halfToFloat32(u16[off + i * 4] ?? 0);
      return sum / (s * s);
    };
    expect(Math.abs(avgFace(rough1Mip, 2) - avgFace(irrMip, 2))).toBeLessThan(0.03);
    expect(Math.abs(avgFace(rough1Mip, 4) - avgFace(irrMip, 4))).toBeLessThan(0.03);
  });

  it('bilinearly interpolates across the equator and meridian wrap without point-truncation bias', () => {
    const w = 128;
    const h = 64;
    const data = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const isSky = y < h / 2;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        data[i] = isSky ? 2.0 : 0.2;
        data[i + 1] = isSky ? 2.0 : 0.2;
        data[i + 2] = isSky ? 2.0 : 0.2;
        data[i + 3] = 1.0;
      }
    }
    const baked = bakeEquirectCubemapPayload({ width: w, height: h, data }, true, false);
    expect(baked).toBeDefined();
    if (baked === undefined) return;
    const u16 = new Uint16Array(
      baked.data.buffer,
      baked.data.byteOffset,
      baked.data.byteLength >>> 1,
    );
    const s = baked.faceSize;
    // +Z face (face 4): rows y = s/2 - 1 (just above equator) and y = s/2 (just below equator)
    // must be symmetric around the exact sky/ground midpoint (1.1), not snapped to 0.2!
    const above = halfToFloat32(u16[(4 * s * s + (s / 2 - 1) * s + s / 2) * 4] ?? 0);
    const below = halfToFloat32(u16[(4 * s * s + (s / 2) * s + s / 2) * 4] ?? 0);
    const avg = (above + below) * 0.5;
    expect(Math.abs(avg - 1.1)).toBeLessThan(0.05);
    expect(above).toBeGreaterThan(1.1);
    expect(below).toBeLessThan(1.1);
    // Point sampling previously snapped both or biased below to 0.2; bilinear gives smooth intermediate value
    expect(below).toBeGreaterThan(0.5);
  });
});
