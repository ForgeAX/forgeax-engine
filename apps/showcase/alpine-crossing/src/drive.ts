import type { Vec } from './tour';

export type Rotation = [number, number, number, number];

export interface FreeCameraPose {
  readonly eye: Vec;
  readonly yaw: number;
  readonly pitch: number;
  readonly fov: number;
}

export interface FreeDriveStepInput {
  readonly forward?: number | undefined;
  readonly right?: number | undefined;
  readonly up?: number | undefined;
  readonly yawDelta?: number | undefined;
  readonly pitchDelta?: number | undefined;
  readonly boost?: boolean | undefined;
  readonly dt?: number | undefined;
}

const MAX_PITCH = 1.48;
const BASE_SPEED = 42;
const BOOST_MULTIPLIER = 2.6;

export function poseFromLookAt(eye: Vec, target: Vec, fov: number): FreeCameraPose {
  const dx = target[0] - eye[0];
  const dy = target[1] - eye[1];
  const dz = target[2] - eye[2];
  const yaw = Math.atan2(-dx, -dz);
  const pitch = Math.atan2(dy, Math.hypot(dx, dz));
  return {
    eye: [eye[0], eye[1], eye[2]],
    yaw,
    pitch: Math.max(-MAX_PITCH, Math.min(MAX_PITCH, pitch)),
    fov,
  };
}

export function freeCameraQuat(yaw: number, pitch: number): Rotation {
  const hy = yaw * 0.5;
  const hp = pitch * 0.5;
  return [
    Math.cos(hy) * Math.sin(hp),
    Math.sin(hy) * Math.cos(hp),
    -Math.sin(hy) * Math.sin(hp),
    Math.cos(hy) * Math.cos(hp),
  ];
}

export function stepFreeCamera(pose: FreeCameraPose, input: FreeDriveStepInput): FreeCameraPose {
  const dt = Math.max(0, Math.min(input.dt ?? 1 / 60, 0.25));
  const yaw = pose.yaw + (input.yawDelta ?? 0);
  const pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, pose.pitch + (input.pitchDelta ?? 0)));
  const speed = BASE_SPEED * (input.boost ? BOOST_MULTIPLIER : 1) * dt;
  const fwd = input.forward ?? 0;
  const right = input.right ?? 0;
  const up = input.up ?? 0;

  const fx = -Math.sin(yaw) * Math.cos(pitch);
  const fy = Math.sin(pitch);
  const fz = -Math.cos(yaw) * Math.cos(pitch);
  const rx = Math.cos(yaw);
  const rz = -Math.sin(yaw);

  return {
    eye: [
      pose.eye[0] + (fx * fwd + rx * right) * speed,
      pose.eye[1] + (fy * fwd + up) * speed,
      pose.eye[2] + (fz * fwd + rz * right) * speed,
    ],
    yaw,
    pitch,
    fov: pose.fov,
  };
}

export function readKeyboardAxes(keys: ReadonlySet<string>): {
  readonly forward: number;
  readonly right: number;
  readonly up: number;
  readonly boost: boolean;
  readonly active: boolean;
} {
  const forward =
    (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) -
    (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
  const right =
    (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) -
    (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
  const up = (keys.has('KeyE') ? 1 : 0) - (keys.has('KeyQ') ? 1 : 0);
  const boost = keys.has('ShiftLeft') || keys.has('ShiftRight');
  return {
    forward,
    right,
    up,
    boost,
    active: forward !== 0 || right !== 0 || up !== 0,
  };
}
