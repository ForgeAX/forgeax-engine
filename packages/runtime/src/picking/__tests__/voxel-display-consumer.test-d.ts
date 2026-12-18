// Public Voxel L1/L6 consumer contract.
//
// Voxel owns grab/split and target succession. Engine owns the submitted
// display mapping; this fixture keeps both routes typechecked without importing
// a private renderer or creating a second spatial transform.
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import {
  computeDisplayScreenRay,
  displayToScenePixel,
  pickDisplay,
  pickVertexDisplay,
  type SubmittedDisplayMapping,
} from '../index';

declare const world: World;
declare const target: EntityHandle;
declare const mapping: SubmittedDisplayMapping | undefined;
declare const outputWidth: number;
declare const outputHeight: number;
declare const pointerX: number;
declare const pointerY: number;

if (mapping !== undefined) {
  const ray = computeDisplayScreenRay(pointerX, pointerY, mapping, outputWidth, outputHeight);
  const entityHit = pickDisplay(world, pointerX, pointerY, mapping, outputWidth, outputHeight);
  const vertexHits = pickVertexDisplay(
    world,
    pointerX,
    pointerY,
    mapping,
    outputWidth,
    outputHeight,
    { limit: 8, radius: 6 },
  );
  const scene = { x: 0, y: 0 };
  const mapped = displayToScenePixel(scene, mapping, pointerX, pointerY);
  void ray;
  void entityHit;
  void vertexHits;
  void target;
  void mapped;
}
