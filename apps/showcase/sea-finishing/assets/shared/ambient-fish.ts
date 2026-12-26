import { GameConfig, HarborReference, type FishingSpotRow } from './game-config.ts';
import { minimumOceanSurfaceY, sampleSurfaceUnder } from './ocean-waves.ts';
import { seabedMeshHeight } from '../geometry/seabed-ecology.ts';

const swimming = GameConfig.harborLife.ambient_fish_swimming;

/** Keep the entire fish below the water, with a stable cruising depth in open water. */
export function ambientFishDepthAt(
  spot: FishingSpotRow,
  x: number,
  z: number,
  time: number,
  depthUnit: number,
  phase: number,
  lengthM: number,
  waveScale: number,
) {
  const offshore = spot.is_offshore;
  const [depthMin, depthMax] = swimming.offshore_depth_range_m;
  const [fractionMin, fractionMax] = swimming.offshore_depth_fraction_range;
  const usableDepth = Math.min(spot.water_depth_m, depthMax! / fractionMax!);
  const low = offshore ? Math.max(depthMin!, usableDepth * fractionMin!) : swimming.shore_depth_range_m[0]!;
  const high = offshore ? Math.max(low, usableDepth * fractionMax!) : swimming.shore_depth_range_m[1]!;
  const bobAmplitude = offshore ? swimming.offshore_bob_amplitude_m : swimming.shore_bob_amplitude_m;
  const bobFrequency = offshore ? swimming.offshore_bob_frequency_rad_s : swimming.shore_bob_frequency_rad_s;
  const targetY = -(low + (high - low) * depthUnit) + Math.sin(time * bobFrequency + phase) * bobAmplitude;

  // A deep-water school swims relative to mean sea level. Taking the lowest possible
  // wave surface as its ceiling prevents fins from breaking the water even in a storm.
  const surface = offshore ? minimumOceanSurfaceY(waveScale)
    : sampleSurfaceUnder(x, z, time, waveScale).heightY - swimming.shore_wave_margin_m;
  const clearance = offshore ? swimming.offshore_surface_clearance_m : swimming.shore_surface_clearance_m;
  const bodyExtent = lengthM * swimming.body_vertical_extent_per_m;
  const upper = surface - clearance - bodyExtent;
  const terrainExtent = HarborReference.terrain.ground.seabed_half_extent_m;
  const bed = Math.abs(x) <= terrainExtent && Math.abs(z) <= terrainExtent
    ? seabedMeshHeight(x, z) : -spot.water_depth_m;
  const lower = bed + swimming.seabed_clearance_m + bodyExtent;

  return { y: Math.min(upper, Math.max(lower, targetY)), visible: lower <= upper };
}
