import {
  type CameraPoseState,
  type Vec3,
  lookYawPitchFromVector,
} from '@forgeax-assets/ue-volumetric-clouds/demo/camera';
/**
 * Exact UE5 -> ForgeaX wall anchor & orientation from
 * `CloudDemo/Source/CloudDemo/CloudDemoPawn.h:L32-L33` and `setup_scene.py:L150-L154`.
 * UE5 cm `(-4400, 17000, 0)` -> ForgeaX meters `(-44.0, 0.0, 170.0)`.
 */
export const WALL_BASE_FX: Vec3 = Object.freeze([-44.0, 0.0, 170.0]);
export const WALL_BASE_YAW_DEG = 121.541;
export const WALL_BASE_YAW_RAD = (WALL_BASE_YAW_DEG * Math.PI) / 180;

/**
 * UE5 `UCameraComponent::SetFieldOfView(106.26f)` is horizontal FOV at 16:9 (`tan(53.13 deg) = 4/3`).
 * Equivalent vertical FOV = `2 * atan((4/3) / (16/9)) = 2 * atan(0.75) ~= 73.7398 deg` (1.2870 rad).
 */
export const CLOUD_DEMO_VERTICAL_FOV_RAD =
  2 * Math.atan((Math.tan((Math.fround(106.26) * Math.PI) / 360) * 9) / 16);

export const WALL_FORWARD_FX: Vec3 = Object.freeze([
  Math.cos(WALL_BASE_YAW_RAD),
  0,
  Math.sin(WALL_BASE_YAW_RAD),
]);

export const WALL_RIGHT_FX: Vec3 = Object.freeze([
  -Math.sin(WALL_BASE_YAW_RAD),
  0,
  Math.cos(WALL_BASE_YAW_RAD),
]);

/**
 * Exact 1:1 port of `ACloudDemoPawn::ApplyOrbitPoseForTheta`
 * (`CloudDemo/Source/CloudDemo/CloudDemoPawn.cpp:L81-L109`), converted cm -> meters.
 */
export function evaluateFigure8OrbitPose(theta: number): CameraPoseState {
  const u = 17.5 * Math.sin(2.0 * theta);
  const v = -9.5 + 21.5 * Math.cos(theta);
  const y = 2.4 + 0.75 * Math.sin(theta);

  const x = WALL_BASE_FX[0] + WALL_RIGHT_FX[0] * u + WALL_FORWARD_FX[0] * v;
  const z = WALL_BASE_FX[2] + WALL_RIGHT_FX[2] * u + WALL_FORWARD_FX[2] * v;

  // Look upward over top edge of 7.5m wall toward volumetric clouds (`+9.60 m`)
  const targetX = WALL_BASE_FX[0];
  const targetY = WALL_BASE_FX[1] + 9.6;
  const targetZ = WALL_BASE_FX[2];

  const { yawDeg, pitchDeg } = lookYawPitchFromVector(targetX - x, targetY - y, targetZ - z);
  return { x, y, z, yawDeg, pitchDeg };
}
