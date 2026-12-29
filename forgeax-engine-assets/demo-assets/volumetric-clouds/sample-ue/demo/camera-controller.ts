import { quat } from '@forgeax/engine/math';

export type Vec3 = readonly [number, number, number];

export type CameraControlMode = 'free-fly' | 'figure8' | 'fixed-pose' | 'auto-demo-fly';

export interface CameraPoseState {
  x: number;
  y: number;
  z: number;
  /** Yaw in degrees in UE5 horizontal plane (`0 = +X`, `90 = +Z_fx = +Y_ue`). */
  yawDeg: number;
  /** Pitch in degrees (`+` looks upward toward sky/clouds). */
  pitchDeg: number;
}

export interface CameraRoute {
  readonly evaluate: (theta: number) => CameraPoseState;
  readonly periodSeconds: number;
}
export interface CameraControllerState {
  readonly route: CameraRoute;
  mode: CameraControlMode;
  orbitTheta: number;
  autoFlyElapsed: number;
  baseFlySpeedMps: number;
  mouseSensitivity: number;
  pose: CameraPoseState;
}

export function forwardFromYawPitch(yawDeg: number, pitchDeg: number): Vec3 {
  const yr = (yawDeg * Math.PI) / 180;
  const pr = (pitchDeg * Math.PI) / 180;
  const cp = Math.cos(pr);
  return [cp * Math.cos(yr), Math.sin(pr), cp * Math.sin(yr)];
}

export function rightFromYaw(yawDeg: number): Vec3 {
  const yr = (yawDeg * Math.PI) / 180;
  return [-Math.sin(yr), 0, Math.cos(yr)];
}

export function lookYawPitchFromVector(
  dx: number,
  dy: number,
  dz: number,
): {
  readonly yawDeg: number;
  readonly pitchDeg: number;
} {
  const horiz = Math.hypot(dx, dz);
  const yawDeg = (Math.atan2(dz, dx) * 180) / Math.PI;
  const pitchDeg = (Math.atan2(dy, Math.max(1e-6, horiz)) * 180) / Math.PI;
  return { yawDeg, pitchDeg };
}

export function createCameraControllerState(
  initialMode: CameraControlMode,
  route: CameraRoute,
): CameraControllerState {
  return {
    route,
    mode: initialMode,
    orbitTheta: Math.PI,
    autoFlyElapsed: 0,
    baseFlySpeedMps: 9.0, // UE5 `BaseFlySpeed = 900.0f` cm/s -> 9.0 m/s
    mouseSensitivity: 0.18,
    pose: route.evaluate(Math.PI),
  };
}

export function resetCameraToOrbitStart(state: CameraControllerState): void {
  state.mode = 'figure8';
  state.orbitTheta = Math.PI;
  state.autoFlyElapsed = 0;
  state.pose = state.route.evaluate(Math.PI);
}

export function setCameraFixedPose(state: CameraControllerState, theta = Math.PI): void {
  state.mode = 'fixed-pose';
  state.orbitTheta = theta;
  state.pose = state.route.evaluate(theta);
}

export function toggleFigure8FreeFly(state: CameraControllerState): void {
  if (state.mode !== 'free-fly') {
    state.mode = 'free-fly';
    state.pose.pitchDeg = Math.max(-85, Math.min(85, state.pose.pitchDeg));
  } else {
    state.mode = 'figure8';
  }
}

export function stepFigure8Orbit(state: CameraControllerState, dt: number): void {
  const angularSpeed = (2 * Math.PI) / state.route.periodSeconds;
  state.orbitTheta += angularSpeed * dt;
  if (state.orbitTheta > 2 * Math.PI) {
    state.orbitTheta -= 2 * Math.PI;
  }
  state.pose = state.route.evaluate(state.orbitTheta);
}

/**
 * Exact 1:1 port of `ACloudDemoPawn::UpdateAutoDemoFly`
 * (`CloudDemo/Source/CloudDemo/CloudDemoPawn.cpp:L123-L147`).
 */
export function stepAutoDemoFly(state: CameraControllerState, dt: number): void {
  state.autoFlyElapsed += dt;
  const t = state.autoFlyElapsed;
  const fwd = forwardFromYawPitch(state.pose.yawDeg, state.pose.pitchDeg);
  const right = rightFromYaw(state.pose.yawDeg);

  state.pose.yawDeg += 12.0 * Math.cos(t * 0.7) * dt;
  state.pose.pitchDeg = Math.max(
    5.0,
    Math.min(32.0, state.pose.pitchDeg + 4.5 * Math.sin(t * 0.6) * dt),
  );

  const moveX = fwd[0] * 7.5 + right[0] * (3.2 * Math.sin(t * 0.9));
  const moveY = fwd[1] * 7.5 + 2.6;
  const moveZ = fwd[2] * 7.5 + right[2] * (3.2 * Math.sin(t * 0.9));

  state.pose.x += moveX * dt;
  state.pose.y = Math.max(1.2, state.pose.y + moveY * dt);
  state.pose.z += moveZ * dt;
}

export interface FreeFlyInput {
  readonly forward: number;
  readonly right: number;
  readonly up: number;
  readonly boost: boolean;
  readonly keyYaw: number;
  readonly keyPitch: number;
  readonly mouseDx: number;
  readonly mouseDy: number;
  readonly wheelSteps: number;
}

export function stepFreeFly(state: CameraControllerState, input: FreeFlyInput, dt: number): void {
  if (input.wheelSteps > 0) {
    state.baseFlySpeedMps = Math.min(80.0, state.baseFlySpeedMps * 1.25 ** input.wheelSteps);
  } else if (input.wheelSteps < 0) {
    state.baseFlySpeedMps = Math.max(1.5, state.baseFlySpeedMps / 1.25 ** -input.wheelSteps);
  }

  state.pose.yawDeg += input.mouseDx * state.mouseSensitivity;
  state.pose.pitchDeg = Math.max(
    -88,
    Math.min(88, state.pose.pitchDeg - input.mouseDy * state.mouseSensitivity),
  );

  const keyLookSpeed = 65.0;
  state.pose.yawDeg += input.keyYaw * keyLookSpeed * dt;
  state.pose.pitchDeg = Math.max(
    -88,
    Math.min(88, state.pose.pitchDeg + input.keyPitch * keyLookSpeed * dt),
  );

  const fwd = forwardFromYawPitch(state.pose.yawDeg, state.pose.pitchDeg);
  const right = rightFromYaw(state.pose.yawDeg);
  let mx = fwd[0] * input.forward + right[0] * input.right;
  let my = fwd[1] * input.forward + input.up;
  let mz = fwd[2] * input.forward + right[2] * input.right;
  const len = Math.hypot(mx, my, mz);
  if (len > 1e-6) {
    mx /= len;
    my /= len;
    mz /= len;
    const speed = state.baseFlySpeedMps * (input.boost ? 3.5 : 1.0);
    state.pose.x += mx * speed * dt;
    state.pose.y += my * speed * dt;
    state.pose.z += mz * speed * dt;
  }
}

export function cameraPoseToTransform(pose: CameraPoseState): {
  readonly pos: Vec3;
  readonly quat: readonly [number, number, number, number];
} {
  const fwd = forwardFromYawPitch(pose.yawDeg, pose.pitchDeg);
  const pos: Vec3 = [pose.x, pose.y, pose.z];
  const q = quat.fromLookAt(
    quat.create(),
    pos,
    [pose.x + fwd[0], pose.y + fwd[1], pose.z + fwd[2]],
    [0, 1, 0],
  );
  return { pos, quat: [q[0], q[1], q[2], q[3]] };
}
