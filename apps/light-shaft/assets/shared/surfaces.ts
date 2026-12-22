import { packFloat32Texture } from '@forgeax/engine/modeling/bake';
import { Materials } from '@forgeax/engine/render';
import type { PackageId } from '@forgeax/engine/pack/source';
import type { Asset } from '@forgeax/engine/types';
import { assetGuid, guidText } from './asset-refs.ts';
import { buildNormalMap, hash, tau, value2 } from './prng.ts';

export const size = 512;
export type Assets = Record<string, Asset>;
type Texel = [r: number, g: number, b: number, height: number, roughness: number, alpha?: number];
export type FoliageOptions = {
  alphaCutoff: number;
};

// Deferred Wave-E GBuffer template (standard_material_shader/015.wgsl:39) writes
// `alpha = clamp(tex_albedo.a * u_mat.albedo.a * ..., 0.0, 1.0)` directly into
// `hdr_emissive.a` (color0.a) after testing `alpha <= alpha_cutoff`, and `fs_grade`
// forwards `scene.a` into the premultiplied WebGPU swapchain. Scaling `baseColor[3]`
// by `OPAQUE_CUTOUT_CEIL / foliage.alphaCutoff` with `alphaCutoff = OPAQUE_CUTOUT_CEIL`
// keeps the exact `tex_albedo.a <= foliage.alphaCutoff` discard boundary across
// GBuffer, Forward, and ShadowCaster while saturating every surviving pixel's output
// alpha to >= 254.5/255 (UNORM8 = 255, alpha = 1.0), eliminating premultiplied white
// background bleed and TAA subpixel alpha flicker without touching engine files.
const OPAQUE_CUTOUT_CEIL = 0.9985;

export function surface(
  out: Assets,
  id: PackageId,
  name: string,
  strength: number,
  sample: (u: number, v: number, x: number, y: number) => Texel,
  foliage?: FoliageOptions,
  metallic = 0,
) {
  const color = new Float32Array(size * size * 4),
    heights = new Float32Array(size * size);
  const orm = new Float32Array(color.length);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = y * size + x,
        j = i * 4;
      const [r, g, b, h, rough, a = 1] = sample(x / size, y / size, x, y);
      color[j] = r;
      color[j + 1] = g;
      color[j + 2] = b;
      color[j + 3] = a;
      heights[i] = h;
      orm[j] = orm[j + 2] = orm[j + 3] = 1;
      orm[j + 1] = rough;
    }
  function texture(channel: string, data: Float32Array) {
    const key = 'texture/' + name + '/' + channel;
    out[key] = packFloat32Texture(
      size,
      size,
      data,
      channel === 'albedo' ? { colorSpace: 'srgb', alphaCutoff: foliage?.alphaCutoff } : { colorSpace: 'linear' },
      channel === 'normal' ? 'normal' : 'color',
    ).unwrap();
    return guidText(assetGuid(id, key));
  }
  const alphaGain = foliage === undefined ? 1 : OPAQUE_CUTOUT_CEIL / foliage.alphaCutoff;
  out['material/' + name] = Materials.standard({
    baseColor: [1, 1, 1, alphaGain],
    metallic,
    roughness: 1,
    baseColorTexture: texture('albedo', color),
    normalTexture: texture('normal', buildNormalMap(heights, size, strength)),
    metallicRoughnessTexture: texture('orm', orm),
    ...(foliage === undefined
      ? {}
      : {
          alphaMode: 'opaque' as const,
          alphaCutoff: OPAQUE_CUTOUT_CEIL,
          renderState: { cullMode: 'none' as const },
          specular: 0.02,
        }),
  });
}

export function bark(out: Assets, id: PackageId) {
  surface(out, id, 'bark', 1.4, (u, v, x, y) => {
    const warp = value2(u * 8, v * 4, 8, 4),
      grain = value2(69 * u + warp * 3, 8 * v, 69, 8);
    const crack = Math.abs(Math.sin(tau * (14 * u + warp + grain * 0.24))) ** 0.36;
    const h = 0.48 * crack + 0.37 * grain + 0.15 * hash(x, y);
    const c = 0.022 + 0.105 * h * h;
    return [c, c * 0.69, c * 0.48, h, 0.94 - 0.14 * h];
  });
}

// Coverage and relief share a canvas so each twig contributes to the normal map.
// Before baking normal/albedo maps, dilate interior RGB and relief across alpha
// boundaries so buildNormalMap never sees a 90-degree height cliff at mask=0 edges
// and mip/bilinear filtering never bleeds background colors into cutout silhouettes.
export class Foliage {
  mask = new Float32Array(size * size);
  relief = new Float32Array(size * size);
  rgb = new Float32Array(size * size * 3);

  dab(x: number, y: number, coverage: number, h: number, r: number, g: number, b: number) {
    if (x < 0 || y < 0 || x >= size || y >= size || coverage <= 0) return;
    const i = y * size + x;
    if (coverage < this.mask[i]) return;
    this.mask[i] = coverage;
    this.relief[i] = h;
    this.rgb[3 * i] = r;
    this.rgb[3 * i + 1] = g;
    this.rgb[3 * i + 2] = b;
  }

  stroke(x: number, y: number, ex: number, ey: number, width: number, r: number, g: number, b: number) {
    const dx = ex - x,
      dy = ey - y,
      steps = Math.ceil(Math.hypot(dx, dy) * 1.3);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps,
        radius = width * (1 - 0.68 * t),
        a = x + t * dx,
        c = y + t * dy;
      for (let j = Math.floor(c - radius); j <= c + radius + 1; j++)
        for (let k = Math.floor(a - radius); k <= a + radius + 1; k++) {
          const d = radius + 0.5 - Math.sqrt((a - k) ** 2 + (c - j) ** 2);
          this.dab(k, j, Math.min(1, d), 0.16 + 0.05 * Math.min(1, Math.max(0, d)), r, g, b);
        }
    }
  }

  publish(out: Assets, id: PackageId, name: string, options: FoliageOptions) {
    const n = size * size;
    const seedThreshold = Math.max(0.55, options.alphaCutoff);
    let valid = new Uint8Array(n);
    let dilRgb = new Float32Array(n * 3);
    let dilH = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      if (this.mask[i] >= seedThreshold) {
        valid[i] = 1;
        dilRgb[3 * i] = this.rgb[3 * i];
        dilRgb[3 * i + 1] = this.rgb[3 * i + 1];
        dilRgb[3 * i + 2] = this.rgb[3 * i + 2];
        dilH[i] = this.relief[i];
      }
    }

    for (let pass = 0; pass < 14; pass++) {
      const nextValid = valid.slice();
      const nextRgb = dilRgb.slice();
      const nextH = dilH.slice();
      for (let y = 0; y < size; y++) {
        const yUp = y > 0 ? y - 1 : 0;
        const yDn = y + 1 < size ? y + 1 : size - 1;
        for (let x = 0; x < size; x++) {
          const i = y * size + x;
          if (valid[i]) continue;
          const xLt = x > 0 ? x - 1 : 0;
          const xRt = x + 1 < size ? x + 1 : size - 1;
          let wSum = 0, sr = 0, sg = 0, sb = 0, sh = 0;
          const neighbors = [
            [yUp * size + x, 1.0],
            [yDn * size + x, 1.0],
            [y * size + xLt, 1.0],
            [y * size + xRt, 1.0],
            [yUp * size + xLt, 0.7],
            [yUp * size + xRt, 0.7],
            [yDn * size + xLt, 0.7],
            [yDn * size + xRt, 0.7],
          ] as const;
          for (const [ni, w] of neighbors) {
            if (!valid[ni]) continue;
            wSum += w;
            sr += dilRgb[3 * ni] * w;
            sg += dilRgb[3 * ni + 1] * w;
            sb += dilRgb[3 * ni + 2] * w;
            sh += dilH[ni] * w;
          }
          if (wSum > 0) {
            nextValid[i] = 1;
            const inv = 1 / wSum;
            nextRgb[3 * i] = sr * inv;
            nextRgb[3 * i + 1] = sg * inv;
            nextRgb[3 * i + 2] = sb * inv;
            nextH[i] = sh * inv;
          }
        }
      }
      valid = nextValid;
      dilRgb = nextRgb;
      dilH = nextH;
    }

    const smoothH = new Float32Array(n);
    for (let y = 0; y < size; y++) {
      const y0 = y > 0 ? y - 1 : 0;
      const y2 = y + 1 < size ? y + 1 : size - 1;
      for (let x = 0; x < size; x++) {
        const x0 = x > 0 ? x - 1 : 0;
        const x2 = x + 1 < size ? x + 1 : size - 1;
        smoothH[y * size + x] =
          (dilH[y0 * size + x0] + 2 * dilH[y0 * size + x] + dilH[y0 * size + x2] +
           2 * dilH[y * size + x0] + 4 * dilH[y * size + x] + 2 * dilH[y * size + x2] +
           dilH[y2 * size + x0] + 2 * dilH[y2 * size + x] + dilH[y2 * size + x2]) / 16;
      }
    }

    surface(
      out,
      id,
      name,
      0.16,
      (_u, _v, x, y) => {
        const i = y * size + x;
        const m = this.mask[i];
        const h = valid[i] ? smoothH[i] : 0.22;
        const r = valid[i] ? dilRgb[3 * i] : 0.042;
        const g = valid[i] ? dilRgb[3 * i + 1] : 0.068;
        const b = valid[i] ? dilRgb[3 * i + 2] : 0.022;
        return [
          r,
          g,
          b,
          h,
          0.93 - 0.05 * h,
          m,
        ];
      },
      options,
    );
  }
}
