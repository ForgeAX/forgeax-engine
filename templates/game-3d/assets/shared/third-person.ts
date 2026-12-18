// This game's third-person tuning and coordinate helpers:
// right-handed +Y up, yaw 0 looks toward world -Z, camera-right is +X,
// and moving the pointer down raises the orbit pitch.
export const INITIAL_CAMERA_PITCH = (12 * Math.PI) / 180;
export const CAMERA_DISTANCE = 6.5;
export const CAMERA_TARGET_HEIGHT = 0.7;

export const POINTER_LOOK = {
  sensitivity: 0.0022,
  minPitch: (-10 * Math.PI) / 180,
  maxPitch: (65 * Math.PI) / 180,
} as const;

export function orbitPosition(
  target: readonly [number, number, number],
  yaw: number,
  pitch: number,
  distance: number,
): [number, number, number] {
  const horizontal = Math.cos(pitch) * distance;
  return [
    target[0] - Math.sin(yaw) * horizontal,
    target[1] + Math.sin(pitch) * distance,
    target[2] + Math.cos(yaw) * horizontal,
  ];
}

export function integratePointerLook(
  yaw: number,
  pitch: number,
  lookX: number,
  lookY: number,
): { readonly yaw: number; readonly pitch: number } {
  const nextYaw = yaw + lookX * POINTER_LOOK.sensitivity;
  const nextPitch = Math.max(
    POINTER_LOOK.minPitch,
    Math.min(POINTER_LOOK.maxPitch, pitch + lookY * POINTER_LOOK.sensitivity),
  );
  return { yaw: nextYaw, pitch: nextPitch };
}

export function cameraRelativeMove(
  yaw: number,
  horizontal: number,
  vertical: number,
): { readonly x: number; readonly z: number; readonly length: number } {
  const sin = Math.sin(yaw);
  const cos = Math.cos(yaw);
  // forward = (sin, -cos), right = (cos, sin)
  const x = sin * vertical + cos * horizontal;
  const z = -cos * vertical + sin * horizontal;
  const length = Math.hypot(x, z);
  if (length <= 1e-6) return { x: 0, z: 0, length: 0 };
  const scale = length > 1 ? 1 / length : 1;
  return { x: x * scale, z: z * scale, length: Math.min(1, length) };
}

export function facingYaw(x: number, z: number): number {
  return Math.atan2(-x, -z);
}
