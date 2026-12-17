import { type Vec3, type Vec3Like, vec3 } from '@forgeax/engine-math';

// Third-person camera math shared by games. One convention throughout: the
// world is right-handed with +Y up, and yaw 0 looks toward world -Z, so
// camera-right is +X. Pitch raises the orbit, and screen Y grows downward, so
// moving the pointer down raises the pitch and looks down. Every function
// that returns a value can write into `out` instead of creating one.

/** A horizontal move in world space. `length` is at most 1. */
export interface HorizontalMove {
  x: number;
  z: number;
  length: number;
}

/** Camera orbit angles in radians. */
export interface OrbitAngles {
  yaw: number;
  pitch: number;
}

export interface PointerLookLimits {
  /** Radians per pointer unit. */
  readonly sensitivity: number;
  readonly minPitch: number;
  readonly maxPitch: number;
}

/** Stick or WASD input projected onto the camera's horizontal axes, clamped to unit length. */
export function cameraRelativeMove(
  yaw: number,
  horizontal: number,
  vertical: number,
  out: HorizontalMove = { x: 0, z: 0, length: 0 },
): HorizontalMove {
  const sin = Math.sin(yaw);
  const cos = Math.cos(yaw);
  // forward = (sin, -cos), right = (cos, sin)
  let x = sin * vertical + cos * horizontal;
  let z = -cos * vertical + sin * horizontal;
  // Not Math.hypot: V8 calls it out of line and boxes both arguments and the result.
  const length = Math.sqrt(x * x + z * z);
  if (length > 1) {
    x /= length;
    z /= length;
  }
  out.x = x;
  out.z = z;
  out.length = Math.min(1, length);
  return out;
}

/** Rotation around +Y that makes authored forward (-Z) face a horizontal move. */
export function facingYaw(moveX: number, moveZ: number): number {
  return Math.atan2(-moveX, -moveZ);
}

/** Apply a pointer movement to orbit angles; pitch stays inside the limits. */
export function integratePointerLook(
  yaw: number,
  pitch: number,
  movementX: number,
  movementY: number,
  limits: PointerLookLimits,
  out: OrbitAngles = { yaw: 0, pitch: 0 },
): OrbitAngles {
  out.yaw = yaw + movementX * limits.sensitivity;
  out.pitch = Math.max(
    limits.minPitch,
    Math.min(limits.maxPitch, pitch + movementY * limits.sensitivity),
  );
  return out;
}

/** The point `distance` behind and above `target` on the orbit. */
export function orbitPosition(
  target: Vec3Like,
  yaw: number,
  pitch: number,
  distance: number,
): [number, number, number];
export function orbitPosition<T extends number[] | Float32Array>(
  target: Vec3Like,
  yaw: number,
  pitch: number,
  distance: number,
  out: T,
): T;
export function orbitPosition(
  target: Vec3Like,
  yaw: number,
  pitch: number,
  distance: number,
  out: number[] | Float32Array = [0, 0, 0],
): number[] | Float32Array {
  const horizontal = Math.cos(pitch) * distance;
  out[0] = (target[0] ?? 0) - Math.sin(yaw) * horizontal;
  out[1] = (target[1] ?? 0) + Math.sin(pitch) * distance;
  out[2] = (target[2] ?? 0) + Math.cos(yaw) * horizontal;
  return out;
}

export interface OrbitClearance {
  /** The unobstructed orbit distance. */
  readonly distance: number;
  /** The ray starts this far from the target, past the followed body's own collider. */
  readonly rayStart: number;
  /** Gap kept between the camera and what blocks the view. */
  readonly wallMargin: number;
  readonly minDistance: number;
}

const ORIGIN: Vec3Like = [0, 0, 0];
const rayOrigin = vec3.create();
const rayDirection = vec3.create();

/**
 * How far the orbit can extend from `target` before something blocks the view.
 * `cast` returns the distance along the ray to the first hit, or undefined; it
 * is the game's physics query, so this package needs no physics dependency.
 * The vectors passed to `cast` are reused by the next call.
 */
export function orbitClearDistance(
  cast: (origin: Vec3, direction: Vec3, maxDistance: number) => number | undefined,
  target: Vec3Like,
  yaw: number,
  pitch: number,
  clearance: OrbitClearance,
): number {
  orbitPosition(target, yaw, pitch, clearance.rayStart, rayOrigin);
  orbitPosition(ORIGIN, yaw, pitch, 1, rayDirection);
  const hit = cast(rayOrigin, rayDirection, clearance.distance - clearance.rayStart);
  if (hit === undefined) return clearance.distance;
  return Math.max(clearance.minDistance, clearance.rayStart + hit - clearance.wallMargin);
}

/** The share of a remaining distance covered in `deltaSeconds` at `rate` (1/s), at any frame rate. */
export function followAmount(rate: number, deltaSeconds: number): number {
  return 1 - Math.exp(-rate * deltaSeconds);
}

export interface OrbitFollowTuning {
  /** The unobstructed orbit distance. */
  readonly distance: number;
  /** Exponential follow rates (1/s) of the eye and of the point it looks at. */
  readonly eyeRate: number;
  readonly lookRate: number;
}

/**
 * A follow camera as two points: `eye`, where the camera is, and `look`, what
 * it aims at. Write them with `setTransformLookAt`. Set `snap` after a
 * teleport to place both at once on the next step.
 */
export interface OrbitFollow {
  readonly eye: [number, number, number];
  readonly look: [number, number, number];
  snap: boolean;
}

export function createOrbitFollow(): OrbitFollow {
  return { eye: [0, 0, 0], look: [0, 0, 0], snap: true };
}

const goal: [number, number, number] = [0, 0, 0];

/**
 * Ease `eye` toward the orbit point and `look` toward `target`. When
 * `clearDistance` is shorter than the tuned distance the view is blocked, and
 * the eye moves in front of the obstacle at once; it eases back out when the
 * view clears.
 */
export function stepOrbitFollow(
  follow: OrbitFollow,
  target: Vec3Like,
  yaw: number,
  pitch: number,
  clearDistance: number,
  deltaSeconds: number,
  tuning: OrbitFollowTuning,
): void {
  orbitPosition(target, yaw, pitch, clearDistance, goal);
  const eyeAmount =
    follow.snap || clearDistance < tuning.distance ? 1 : followAmount(tuning.eyeRate, deltaSeconds);
  const lookAmount = follow.snap ? 1 : followAmount(tuning.lookRate, deltaSeconds);
  for (let axis = 0; axis < 3; axis++) {
    const eye = follow.eye[axis] ?? 0;
    follow.eye[axis] = eye + ((goal[axis] ?? 0) - eye) * eyeAmount;
    const look = follow.look[axis] ?? 0;
    follow.look[axis] = look + ((target[axis] ?? 0) - look) * lookAmount;
  }
  follow.snap = false;
}
