import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { Transform } from '@forgeax/engine-scene';
import { XrOrigin } from './components.js';

export interface XrTeleportHit {
  readonly hit: boolean;
  readonly point: readonly [number, number, number];
  readonly sampleCount: number;
}

export interface XrParabolicArcOptions {
  /** Launch speed in meters/second (default 6.5 m/s). */
  readonly speed?: number;
  /** Gravity acceleration magnitude in m/s^2 (default 9.81). */
  readonly gravity?: number;
  /** Integration timestep per arc segment in seconds (default 0.04). */
  readonly stepDt?: number;
  /** Maximum number of arc samples (default 32). */
  readonly maxSteps?: number;
  /** Analytical fallback ground height in meters when no custom segment hit test is given. */
  readonly floorY?: number;
  /** Optional custom world-space segment tester (e.g. Rapier3D PhysicsWorld.raycast). */
  readonly testSegment?: (
    from: readonly [number, number, number],
    to: readonly [number, number, number],
  ) => readonly [number, number, number] | null;
}

function writeArcSample(
  outSamples: Float32Array | undefined,
  sampleIndex: number,
  x: number,
  y: number,
  z: number,
): void {
  if (!outSamples || outSamples.length < (sampleIndex + 1) * 3) return;
  const base = sampleIndex * 3;
  outSamples[base] = x;
  outSamples[base + 1] = y;
  outSamples[base + 2] = z;
}

function testArcSegment(
  prev: readonly [number, number, number],
  cur: readonly [number, number, number],
  floorY: number,
  customTest: XrParabolicArcOptions['testSegment'],
): readonly [number, number, number] | null {
  if (customTest) {
    return customTest(prev, cur);
  }
  if (prev[1] >= floorY && cur[1] <= floorY && prev[1] > cur[1]) {
    const frac = (prev[1] - floorY) / (prev[1] - cur[1]);
    return [prev[0] + (cur[0] - prev[0]) * frac, floorY, prev[2] + (cur[2] - prev[2]) * frac];
  }
  return null;
}

/**
 * Samples a ballistic parabolic teleport arc from a controller aim pose in world space.
 * Writes packed XYZ coordinates into `outSamples` (when provided) with zero heap allocation
 * per step once the caller reuses the scratch `Float32Array`.
 */
export function sampleParabolicTeleportArc(
  origin: readonly [number, number, number],
  forward: readonly [number, number, number],
  options: XrParabolicArcOptions = {},
  outSamples?: Float32Array,
): XrTeleportHit {
  const speed = options.speed ?? 6.5;
  const gravity = options.gravity ?? 9.81;
  const stepDt = options.stepDt ?? 0.04;
  const maxSteps = Math.max(2, options.maxSteps ?? 32);
  const floorY = options.floorY ?? 0;

  const flen = Math.hypot(forward[0], forward[1], forward[2]) || 1;
  const vx = (forward[0] / flen) * speed;
  const vy0 = (forward[1] / flen) * speed;
  const vz = (forward[2] / flen) * speed;

  let prevX = origin[0];
  let prevY = origin[1];
  let prevZ = origin[2];
  let sampleCount = 1;
  writeArcSample(outSamples, 0, prevX, prevY, prevZ);

  for (let i = 1; i < maxSteps; i++) {
    const t = i * stepDt;
    const curX = origin[0] + vx * t;
    const curY = origin[1] + vy0 * t - 0.5 * gravity * t * t;
    const curZ = origin[2] + vz * t;

    const hitPt = testArcSegment(
      [prevX, prevY, prevZ],
      [curX, curY, curZ],
      floorY,
      options.testSegment,
    );
    if (hitPt) {
      writeArcSample(outSamples, sampleCount, hitPt[0], hitPt[1], hitPt[2]);
      return { hit: true, point: hitPt, sampleCount: sampleCount + 1 };
    }

    writeArcSample(outSamples, sampleCount, curX, curY, curZ);
    sampleCount += 1;
    prevX = curX;
    prevY = curY;
    prevZ = curZ;
  }

  return { hit: false, point: [prevX, prevY, prevZ], sampleCount };
}

function rotateY(x: number, z: number, yawRad: number): [number, number] {
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  // Right-handed Y-up rotation: x' = x*cos + z*sin, z' = -x*sin + z*cos
  return [x * c + z * s, -x * s + z * c];
}

function yawFromQuat(q: ArrayLike<number>): number {
  const qx = q[0] ?? 0;
  const qy = q[1] ?? 0;
  const qz = q[2] ?? 0;
  const qw = q[3] ?? 1;
  const siny = 2 * (qw * qy + qx * qz);
  const cosy = 1 - 2 * (qy * qy + qz * qz);
  return Math.atan2(siny, cosy);
}

/**
 * Teleports `XrOrigin` so the user's current physical head XZ lands precisely at
 * `targetWorldPos` without resetting or fighting the OpenXR tracking space.
 */
export function applyTeleportToXrOrigin(
  world: World,
  originEntity: EntityHandle,
  headTrackingPos: readonly [number, number, number],
  targetWorldPos: readonly [number, number, number],
): boolean {
  const originRes = world.get(originEntity, XrOrigin);
  const trRes = world.get(originEntity, Transform);
  if (!originRes.ok || !trRes.ok) {
    return false;
  }
  const scale = originRes.value.trackingScale > 0 ? originRes.value.trackingScale : 1;
  const yaw = yawFromQuat(trRes.value.quat);
  const [hxWorld, hzWorld] = rotateY(headTrackingPos[0] * scale, headTrackingPos[2] * scale, yaw);
  world.set(originEntity, Transform, {
    pos: new Float32Array([
      targetWorldPos[0] - hxWorld,
      targetWorldPos[1],
      targetWorldPos[2] - hzWorld,
    ]),
  });
  return true;
}

/**
 * Applies a comfort snap-turn around the user's current head XZ pivot in world space
 * (so turning in place never swings the user laterally around the room origin).
 */
export function applySnapTurnToXrOrigin(
  world: World,
  originEntity: EntityHandle,
  headTrackingPos: readonly [number, number, number],
  deltaYawRadians: number,
): boolean {
  const originRes = world.get(originEntity, XrOrigin);
  const trRes = world.get(originEntity, Transform);
  if (!originRes.ok || !trRes.ok) {
    return false;
  }
  const scale = originRes.value.trackingScale > 0 ? originRes.value.trackingScale : 1;
  const oldYaw = yawFromQuat(trRes.value.quat);
  const newYaw = oldYaw + deltaYawRadians;
  const [oldHx, oldHz] = rotateY(headTrackingPos[0] * scale, headTrackingPos[2] * scale, oldYaw);
  const [newHx, newHz] = rotateY(headTrackingPos[0] * scale, headTrackingPos[2] * scale, newYaw);
  const headWorldX = (trRes.value.pos[0] ?? 0) + oldHx;
  const headWorldZ = (trRes.value.pos[2] ?? 0) + oldHz;
  const half = newYaw * 0.5;
  world.set(originEntity, Transform, {
    pos: new Float32Array([headWorldX - newHx, trRes.value.pos[1] ?? 0, headWorldZ - newHz]),
    quat: new Float32Array([0, Math.sin(half), 0, Math.cos(half)]),
  });
  return true;
}
