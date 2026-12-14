// This game's third-person tuning. The camera and movement math is
// `@forgeax/engine/scene`: yaw 0 looks toward world -Z, camera-right is +X,
// and moving the pointer down raises the orbit pitch.
export const INITIAL_CAMERA_PITCH = (12 * Math.PI) / 180;
export const CAMERA_DISTANCE = 6.5;
export const CAMERA_TARGET_HEIGHT = 0.7;

export const POINTER_LOOK = {
  sensitivity: 0.0022,
  minPitch: (-10 * Math.PI) / 180,
  maxPitch: (65 * Math.PI) / 180,
} as const;
