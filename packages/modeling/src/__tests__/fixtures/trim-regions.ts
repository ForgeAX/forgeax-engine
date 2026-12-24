import type { TrimRegion } from '../../uv';

// A 32 x 32 texel span between pixel centers on a 512 x 512 sheet.
export const bolt: TrimRegion = {
  sheet: 'kit',
  id: 'bolt',
  family: 'bolt',
  scale: 1,
  variant: 0,
  resolution: 512,
  rect: [16, 96, 33, 33],
  uv: [16 / 512, 96 / 512, 49 / 512, 129 / 512],
  size: [0.125, 0.125],
  density: [256, 256],
  tiling: 'none',
  inset: 0.5,
};
