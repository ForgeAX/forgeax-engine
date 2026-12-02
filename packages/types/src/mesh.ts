// @forgeax/engine-types mesh-specific additions.
//
// MeshAsset remains the public geometry POD in index.ts for compatibility with
// the existing asset union. LOD facts live in this focused module so producers
// and consumers share one vocabulary without introducing a second asset kind.

import type { AssetHandle } from './asset-handle.js';
import type { AssetGuid } from './index.js';

/** One lower-detail geometry selected from a root MeshAsset. */
export interface MeshLodLevel {
  /** Ordinary MeshAsset GUID for the lower-detail geometry. */
  readonly mesh: AssetGuid | AssetHandle<'mesh'>;
  /**
   * Screen size below which this level is drawn: the world bounding sphere's
   * diameter over the view height (Unreal `ScreenSize`). Positive and strictly
   * decreasing by level; values above 1 switch a large mesh near the camera.
   * Use {@link lodScreenSize} to author a switch distance.
   */
  readonly screenSize: number;
}

export interface LodScreenSizeInput {
  /** World bounding-sphere radius of the root mesh, in metres. */
  readonly radius: number;
  /** Camera-to-centre distance at which the level should start, in metres. */
  readonly distance: number;
  /** Vertical field of view of the camera that should see the switch, in radians. */
  readonly fovY: number;
}

/**
 * The `MeshLodLevel.screenSize` at which a perspective view of vertical field
 * of view `fovY` reaches a sphere of `radius` at `distance`:
 * `radius / (distance * tan(fovY / 2))`. A narrower field of view (zoom) then
 * keeps detail farther out, as screen-size selection does in Unreal.
 */
export function lodScreenSize(input: LodScreenSizeInput): number {
  const { radius, distance, fovY } = input;
  if (!(radius > 0) || !(distance > 0) || !(fovY > 0) || !(fovY < Math.PI)) {
    throw new RangeError('lodScreenSize needs radius > 0, distance > 0 and fovY in (0, PI)');
  }
  return radius / (distance * Math.tan(fovY / 2));
}
