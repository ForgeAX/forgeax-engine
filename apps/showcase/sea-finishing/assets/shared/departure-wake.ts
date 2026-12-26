import { GameConfig } from './game-config.ts';

export const departureWakeConfig = GameConfig.harborLife.departure_wake;

// 每个航迹采样点在完整的横向波面上分层撒布泡沫，避免出现几条固定的尾迹线。
const patchesPerRow = departureWakeConfig.patches_per_row + departureWakeConfig.near_extra_patches_per_row;
const rowCount = Math.ceil(departureWakeConfig.max_length_m / departureWakeConfig.row_spacing_m) + 2;
export const departureWakeKeys = Array.from({ length: rowCount * patchesPerRow }, (_, i) => `depart_wake_patch_${i}`);

function smoothstep(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

function randomUnit(row: number, lane: number, salt: number): number {
  let n = Math.imul(row + 1, 374761393) ^ Math.imul(lane + 1, 668265263) ^ Math.imul(salt + 1, 1274126177);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function rangeValue(range: readonly number[], t: number): number {
  return range[0]! + (range[1]! - range[0]!) * t;
}

export type DepartureWakePatch = {
  readonly x: number;
  readonly z: number;
  readonly yawRad: number;
  readonly widthM: number;
  readonly lengthM: number;
  readonly behindM: number;
  readonly row: number;
  readonly strength: number;
};

/** 按船实际驶过的距离生成固定在世界航迹中的泡沫，分配循环槽位以保持历史泡沫位置连续。 */
export function sampleDepartureWakePatch(index: number, boatOriginX: number, boatOriginZ: number, travelM: number, throttle: number): DepartureWakePatch | null {
  const cfg = departureWakeConfig;
  const slot = Math.floor(index / patchesPerRow);
  const lane = index % patchesPerRow;
  const newest = Math.floor(travelM / cfg.row_spacing_m);
  const row = newest - ((newest - slot) % rowCount + rowCount) % rowCount;
  if (row < 0) return null;

  const rowTravelM = row * cfg.row_spacing_m;
  const behindM = travelM - rowTravelM;
  if (behindM >= cfg.max_length_m) return null;
  const densePatch = lane >= cfg.patches_per_row;
  if (densePatch && behindM >= cfg.near_dense_length_m) return null;

  const age = behindM / cfg.max_length_m;
  // 分层采样整个船尾横截面，每一排的相位和片间距都不同，中心与外围自然过渡。
  const shift = randomUnit(row, 0, 7);
  const withinStratum = (randomUnit(row, lane, 0) + shift) % 1;
  const stratum = densePatch ? lane - cfg.patches_per_row : lane;
  const stratumCount = densePatch ? cfg.near_extra_patches_per_row : cfg.patches_per_row;
  const stratified = (stratum + withinStratum) / stratumCount;
  // 额外泡沫仅填充近船尾的中央区域，离船一定距离后逐渐消失。
  const cross = (stratified * 2 - 1) * (densePatch ? cfg.near_dense_width_ratio : 1);
  const edge = Math.abs(cross);
  const spread = Math.tan(cfg.wake_spread_deg * Math.PI / 180);
  const halfWidth = cfg.wake_start_half_width_m + behindM * spread;
  const crossFade = 1 - cfg.edge_fade * edge * edge;
  const crestPulse = 0.5 + 0.5 * Math.cos(rowTravelM / cfg.crest_spacing_m * Math.PI * 2);
  const crestStrength = densePatch ? 1 : 1 - cfg.crest_strength_variation * crestPulse;
  const formed = smoothstep(behindM / cfg.formation_distance_m);
  const decay = 1 - smoothstep((age - cfg.fade_start_ratio) / (1 - cfg.fade_start_ratio));
  const denseFade = densePatch
    ? 1 - smoothstep((behindM / cfg.near_dense_length_m - cfg.near_dense_fade_start_ratio) / (1 - cfg.near_dense_fade_start_ratio))
    : 1;
  const strength = formed * decay * crossFade * crestStrength * denseFade * Math.max(0, Math.min(1, throttle));
  if (strength <= 0.001) return null;

  // 横向浪脊向两边弯曲，位置保持在已经驶过的航迹上，避免跟随船尾拉伸。
  const zJitter = (randomUnit(row, lane, 2) - 0.5) * cfg.row_spacing_m;
  const curveOffset = edge * edge * cfg.crest_curve_m;
  const yaw = cross * cfg.crest_yaw_deg + (randomUnit(row, lane, 3) - 0.5) * cfg.yaw_jitter_deg;
  const widthRoll = randomUnit(row, lane, 4);
  const lengthRoll = randomUnit(row, lane, 5);
  const widthM = rangeValue(cfg.center_width_m, widthRoll) * (1 - edge) + rangeValue(cfg.crest_width_m, widthRoll) * edge;
  const lengthM = rangeValue(cfg.center_length_m, lengthRoll) * (1 - edge) + rangeValue(cfg.crest_length_m, lengthRoll) * edge;
  const growth = Math.sqrt(strength);

  return {
    x: boatOriginX + cross * halfWidth,
    z: boatOriginZ - rowTravelM + cfg.stern_offset_m + zJitter + curveOffset,
    yawRad: yaw * Math.PI / 180,
    widthM: widthM * growth,
    lengthM: lengthM * growth,
    behindM,
    row,
    strength,
  };
}
