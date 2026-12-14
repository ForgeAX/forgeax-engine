export {
  SOULS_CAMERA_DEFAULTS,
  SoulsCameraSolver,
  clamp,
  expHalfLifeAlpha,
  projectWorldToNdcInto,
  projectWorldToScreenNorm,
  smoothstep,
  wrapAngleRad,
} from './camera-solver.ts';
export type {
  CameraEnvRaycastFn,
  CameraSolveOutput,
  MutableNdcProjectionResult,
  MutableScreenProjectionResult,
  ScreenProjectionResult,
  SoulsCameraConfig,
  SoulsCameraStepInput,
} from './camera-solver.ts';

export {
  SOULS_LOCKON_DEFAULTS,
  SoulsLockOnSolver,
} from './lockon-solver.ts';
export type {
  LockBreakReason,
  LockOnCameraContext,
  LockOnCandidate,
  LockOnLosFn,
  LockOnState,
  LockOnStepInput,
  LockToggleResult,
  SoulsLockOnConfig,
} from './lockon-solver.ts';
