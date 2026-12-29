import { halfFloat } from '@forgeax/engine-math';
import { DFG_EDGE, DFG_ROUGHNESS_STOPS, DFG_VIEW_STOPS } from '../kernel/forward-dfg.js';
import { UNIFORM_FITTED_DFG, uniformUsesScreenMasks } from '../kernel/forward-pass-variant.js';
import { UNIFORM_PBR_FLAG_INLINE_SSR } from '../kernel/shared-pbr-wgsl.js';
import type { KernelAssetApi } from './kernel-interfaces.js';
import { TEXTURE_FORMAT_RG16_FLOAT } from './kernel-primitives.js';
import { createLazyLut } from './lazy-lut.js';
import type { KernelStandardPipelineFrame, KernelUniformFallbackDraw } from './types.js';

// CPU mirror of brdf.wgsl's approximateDirectDfg, compared against that shader
// on the GPU. Bake only the two coefficients. Energy is their sum, so direct
// lighting and IBL share the same error and the same fetch.
function writeFit(out: Uint16Array, index: number, r: number, v: number): void {
  const a = r * r;
  const sv = Math.sqrt(v);
  const g = a / Math.max(a + v, 1e-5);
  const h = r / Math.max(r + sv, 1e-5);
  const h2 = h * h;
  const omr = 1 - r;
  const omr2 = omr * omr;
  const oms = 1 - sv;
  const oms2 = oms * oms;
  const br0 = 4 * r * omr2 * omr;
  const br1 = 6 * a * omr2;
  const br2 = 4 * a * r * omr;
  const br3 = a * a;
  const bs0 = oms2 * oms;
  const bs1 = 3 * sv * oms2;
  const bs2 = 3 * v * oms;
  const bs3 = v * sv;
  const essLoss =
    br0 * (0.0556640625 * bs0 - 0.106201171875 * bs1 - 0.041259765625 * bs2 + 0.1103515625 * bs3) +
    br1 * (-0.068359375 * bs0 + 0.1943359375 * bs1 - 0.07373046875 * bs2 - 0.340576171875 * bs3) +
    br2 *
      (0.036376953125 * bs0 + 0.011962890625 * bs1 + 0.34619140625 * bs2 + 0.391845703125 * bs3) +
    br3 * (-0.018310546875 * bs0 + 0.3056640625 * bs1 + 0.4658203125 * bs2 + 0.60791015625 * bs3) +
    0.611572265625 * g * (1 - g) -
    0.27978515625 * h * (1 - h) -
    0.08154296875 * g * omr +
    0.1259765625 * h * omr;
  const energy = Math.min(1, Math.max(0, 1 - essLoss));
  const u = 1 - v;
  const u2 = u * u;
  const f5 = u2 * u2 * u;
  const biasDelta =
    u *
      (r * (5.422661 - 8.505972 * sv + 3.180477 * v) +
        a * (3.077133 - 3.356553 * r + 0.563756 * a + 4.118037 * sv - 1.485924 * v) +
        g * (-0.625405 + 0.611493 * g - 2.779054 * r + 1.770059 * a) +
        h * (-0.840801 + 2.454665 * h - 0.903527 * h2 - 4.303969 * r - 0.457661 * a)) +
    f5 * (-2.773794 * r + 1.604709 * a + 0.694344 * h - 0.865551 * h2 - 0.253131 * g);
  const bias = Math.min(energy, Math.max(0, f5 + biasDelta));
  out[index] = halfFloat.f32ToF16(energy - bias);
  out[index + 1] = halfFloat.f32ToF16(bias);
}

export function bakeForwardDfgLut(): Uint8Array {
  const values = new Uint16Array(2 * DFG_EDGE * DFG_EDGE);
  const roughness = new Float64Array(DFG_EDGE);
  for (let x = 0; x < DFG_EDGE; x++)
    roughness[x] = 2 ** ((x / (DFG_EDGE - 1) - 1) * DFG_ROUGHNESS_STOPS);
  for (let y = 0; y < DFG_EDGE; y++) {
    const v = 2 ** ((y / (DFG_EDGE - 1) - 1) * DFG_VIEW_STOPS);
    for (let x = 0; x < DFG_EDGE; x++)
      writeFit(values, 2 * (y * DFG_EDGE + x), roughness[x] as number, v);
  }
  return new Uint8Array(values.buffer);
}

export function createForwardDfgLut(
  assets: Pick<KernelAssetApi, 'createTexture' | 'destroyTexture'>,
) {
  return createLazyLut(
    assets,
    {
      width: DFG_EDGE,
      height: DFG_EDGE,
      format: TEXTURE_FORMAT_RG16_FLOAT,
      label: 'standard.forward-dfg',
    },
    bakeForwardDfgLut,
  );
}

// The mask-free opaque layout has room for the LUT. Keep the analytic path for
// custom surfaces, inline SSR (texture budget), and the explicit mobile BRDF.
export function forwardDfgFlags(
  frame: KernelStandardPipelineFrame,
  draw: KernelUniformFallbackDraw,
  flags: number,
): number {
  if (
    uniformUsesScreenMasks(flags) ||
    (flags & UNIFORM_PBR_FLAG_INLINE_SSR) !== 0 ||
    draw.customSurface ||
    draw.mobileBrdf ||
    draw.unlit ||
    !frame.float16Filterable
  )
    return 0;
  return frame.getForwardDfgLut?.() ? UNIFORM_FITTED_DFG : 0;
}
