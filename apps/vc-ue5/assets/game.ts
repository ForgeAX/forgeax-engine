import { evaluateFigure8OrbitPose } from './camera-controller.ts';
import { InputFrameStartScan } from '@forgeax/engine/input';
import { createCloudDemo } from '@forgeax-assets/ue-volumetric-clouds/demo/engine';
import { GROUND_ENTITY_KEYS, GROUND_SCENE_KEY } from './ground-scene.ts';
import { degrees, sceneViews, type GroundCamera } from './terrain.ts';

export function groundPose(camera: GroundCamera) {
  const { x, y, z, yaw, pitch } = camera;
  // Ground yaw is measured from -Z. CloudDemo yaw is measured from +X.
  return { x, y, z, yawDeg: yaw / degrees - 90, pitchDeg: pitch / degrees };
}

export const engine = createCloudDemo({
  inputAfter: InputFrameStartScan,
  sceneKey: GROUND_SCENE_KEY,
  entityKeys: GROUND_ENTITY_KEYS,
  route: { evaluate: evaluateFigure8OrbitPose, periodSeconds: 22 },
  resetMode: 'free-fly',
  viewpoints: {
    wall: () => evaluateFigure8OrbitPose(Math.PI),
    ...Object.fromEntries(
      Object.entries(sceneViews).map(([id, view]) => [id, () => groundPose(view.pose)]),
    ),
  },
});
