// Morning mist banks lying on the reservoir and in the hollows of its far shore (shot 1
// concept: low white banks along the far shore, the forest thinning into them, the near
// water clear so it mirrors). One density volume (`VolumetricFog` sampling `density`)
// replaces the three flat boxes, whose top edges read as ruled sheets.
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import type { Asset } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { SHOT1, toCamera } from './approach-layout.ts';
import { DAM } from './dam-layout.ts';
import { fbm2, smoothstep } from './noise.ts';
import { rangeGroundAt } from './range-field.ts';
import { TERRAIN } from './terrain-constants.ts';
import { terrainHeightAt } from './terrain-field.ts';

export const MIST_PACKAGE = definePackageId('019fb7ce-6d00-7000-8000-000000000000');
export const mistBanksTexture = () => AssetGuid.derive(MIST_PACKAGE, 'texture/mist-banks');
export const valleyFogTexture = () => AssetGuid.derive(MIST_PACKAGE, 'texture/valley-fog');

/** World box of the banks: the water from behind the dam to the far forest, and 46 m up. */
export const MIST_BANKS = Object.freeze({
  // Round 42: out to the far range's foot, where the lake now ends (approach-layout.ts `RESERVOIR`).
  min: [DAM.x + 6, TERRAIN.waterLevel - 0.5, -420] as const,
  max: [1180, TERRAIN.waterLevel + 64, 700] as const,
  /** Texels along X, Y and Z. */
  size: [280, 40, 280] as const,
});

function banks(): Asset {
  const [nx, ny, nz] = MIST_BANKS.size;
  const data = new Uint8Array(nx * ny * nz);
  for (let k = 0; k < nz; k++)
    for (let i = 0; i < nx; i++) {
      const x = MIST_BANKS.min[0] + ((i + 0.5) / nx) * (MIST_BANKS.max[0] - MIST_BANKS.min[0]);
      const z = MIST_BANKS.min[2] + ((k + 0.5) / nz) * (MIST_BANKS.max[2] - MIST_BANKS.min[2]);
      const ground = Math.max(TERRAIN.waterLevel, terrainHeightAt(x, z));
      const [ahead] = toCamera(x, z);
      // Banks gather toward the far shore of shot 1 and stay off the near water.
      const far = smoothstep(330, 720, ahead);
      // Long banks lying across the view with gaps between them; wisps within.
      const bank = fbm2(x / 160, z / 70, 4, 7101) * 0.5 + 0.5;
      const wisp = fbm2(x / 28, z / 18, 3, 7103) * 0.5 + 0.5;
      // Round 43: patchier (0.5 to 0.7 was one continuous strip along the far shore).
      const cover = smoothstep(0.56, 0.78, bank * 0.6 + wisp * 0.4);
      // Thicker over water and in hollows than on the slopes.
      const overWater = 1 - smoothstep(0.5, 6, ground - TERRAIN.waterLevel);
      // Round 43: lying on the water (was 3 + 9 bank + 10 far: a bright wall over the shore).
      const top = 2 + 5 * bank + 6 * far * (0.3 + 0.7 * wisp);
      const weight = cover * (0.03 + 0.97 * far * far) * (0.4 + 0.6 * overWater);
      // Round 37: valley fog lying level in the hollows between the far shore's knolls
      // (concept: mist in layers over the far forest, the knolls standing out of it). It fills
      // up to a level that drifts along the shore, so it pools in the low ground.
      const beyond = smoothstep(560, 900, ahead);
      const level = TERRAIN.waterLevel + 5 + 9 * bank + 5 * wisp;
      const pool = beyond * smoothstep(0.45, 0.72, bank * 0.5 + wisp * 0.5);
      for (let j = 0; j < ny; j++) {
        const y = MIST_BANKS.min[1] + ((j + 0.5) / ny) * (MIST_BANKS.max[1] - MIST_BANKS.min[1]);
        const above = y - ground;
        if (above < -0.5) continue;
        // Dense at the base, a soft top that rises and falls along the bank.
        const blanket = weight * (1 - smoothstep(top * 0.35, top, above));
        const valley = pool * (1 - smoothstep(level - 7, level, y)) * 0.45;
        const d = Math.max(blanket, valley);
        data[i + nx * (j + ny * k)] = Math.round(Math.max(0, Math.min(1, d)) * 255);
      }
    }
  return {
    kind: 'texture',
    shape: { viewDimension: '3d', extent: { width: nx, height: ny, depth: nz } },
    format: 'r8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data,
  } as Asset;
}

/**
 * Round 44: valley fog over the far range beyond the lake (concept: layered white fog lying
 * in the valleys between the mid ridges, the ridges standing out of it). World box over the
 * range from 1.15 to 4.2 km ahead of shot 1 and 1.5 km either side; fog fills each hollow up
 * to a level that drifts across the range, so the ridges rise out of it in layers.
 */
export const VALLEY_FOG = Object.freeze({
  min: [760, -8, -1450] as const,
  max: [4240, 160, 1990] as const,
  size: [192, 24, 192] as const,
});

function valley(): Asset {
  const [nx, ny, nz] = VALLEY_FOG.size;
  const view = { eye: SHOT1.position, axis: Math.atan2(SHOT1.target[2] - SHOT1.position[2], SHOT1.target[0] - SHOT1.position[0]) };
  const data = new Uint8Array(nx * ny * nz);
  for (let k = 0; k < nz; k++)
    for (let i = 0; i < nx; i++) {
      const x = VALLEY_FOG.min[0] + ((i + 0.5) / nx) * (VALLEY_FOG.max[0] - VALLEY_FOG.min[0]);
      const z = VALLEY_FOG.min[2] + ((k + 0.5) / nz) * (VALLEY_FOG.max[2] - VALLEY_FOG.min[2]);
      const [ahead] = toCamera(x, z);
      const near = smoothstep(1150, 1600, ahead);
      if (near <= 0) continue;
      const ground = rangeGroundAt(view, x, z);
      // Long banks across the view with gaps between them, wisps within.
      const bank = fbm2(x / 520, z / 260, 4, 7111) * 0.5 + 0.5;
      const wisp = fbm2(x / 120, z / 90, 3, 7113) * 0.5 + 0.5;
      const cover = smoothstep(0.3, 0.62, bank * 0.65 + wisp * 0.35);
      const level = 28 + 50 * bank + 18 * wisp;
      for (let j = 0; j < ny; j++) {
        const y = VALLEY_FOG.min[1] + ((j + 0.5) / ny) * (VALLEY_FOG.max[1] - VALLEY_FOG.min[1]);
        if (y < ground - 4) continue;
        const fill = 1 - smoothstep(level - 26, level, y);
        const d = fill * (0.3 + 0.7 * cover) * near;
        data[i + nx * (j + ny * k)] = Math.round(Math.max(0, Math.min(1, d)) * 255);
      }
    }
  return {
    kind: 'texture',
    shape: { viewDimension: '3d', extent: { width: nx, height: ny, depth: nz } },
    format: 'r8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data,
  } as Asset;
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: MIST_PACKAGE,
  name: 'Highlands / Mist',
  build: () => ok({ 'texture/mist-banks': banks(), 'texture/valley-fog': valley() }),
});
