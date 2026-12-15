// @forgeax/engine-input -- public surface (charter F2 minimal surface).
//
// AI users:
//   - Insert the `InputBackend` producer as a World resource under
//     `INPUT_BACKEND_KEY`, then add the `InputFrameStartScan` system token to
//     the schedule. After `world.update()` runs, read the snapshot through
//     `world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY)`.
//   - In a browser context, attach a PointerLock-aware producer with
//     `attachBrowserInputBackend(canvas)`; the returned callable is
//     both a detach handle and an `InputBackend`.
//   - For headless tests / pre-start fixtures, `createInputSnapshot()`
//     returns an empty snapshot whose accessors all evaluate to false /
//     `{ x: 0, y: 0 }` (charter P3: empty signal is the signal).
//
// Single import path:
//   import {
//     attachBrowserInputBackend,
//     INPUT_BACKEND_KEY,
//     InputFrameStartScan,
//     createInputSnapshot,
//     INPUT_SNAPSHOT_RESOURCE_KEY,
//     type InputSnapshot,
//     type InputBackend,
//   } from '@forgeax/engine-input';

export * from './action-state';
export {
  attachBrowserInputBackend,
  type BrowserInputBackendOptions,
  type PointerLockProvider,
} from './browser-backend';
export * from './canvas-input-boundary';
export * from './composite-backend';
export * from './frame-start-scan-system';
export type {
  GamepadFeedback,
  GamepadFeedbackAdmission,
  GamepadFeedbackIntent,
  GamepadFeedbackResult,
  GamepadFeedbackStatus,
  GamepadFeedbackTarget,
  GamepadRumble,
} from './gamepad-feedback';
export {
  createGamepadFeedback,
  GAMEPAD_FEEDBACK_CAPACITY,
} from './gamepad-feedback';
export { diffGamepadFrame } from './gamepad-frame';
export type {
  GestureEvent,
  GestureState,
  SwipeDirection,
} from './gesture-recognizer';
export {
  DOUBLE_TAP_DISTANCE,
  DOUBLE_TAP_INTERVAL_MS,
  IDENTITY_GESTURE,
  LONG_PRESS_DURATION_MS,
  LONG_PRESS_SLOP,
  SWIPE_VELOCITY_THRESHOLD,
  SWIPE_WINDOW_MS,
} from './gesture-recognizer';
export type {
  Capabilities,
  GamepadAxisIndex,
  GamepadButtonIndex,
  GamepadSlotSample,
  InputBackend,
  InputBackendSample,
  InputSnapshot,
  MouseButtonIndex,
  PointerPhaseEvent,
  PointerSample,
  PointerType,
  VirtualAxisSample,
  VirtualControls,
  VirtualJoystickConfig,
  XrControllerInputSample,
  XrHandInputSample,
  XrInputHand,
  XrInputReader,
  XrInputSample,
  XrPoseSnapshot,
} from './input-snapshot';
export { createInputSnapshot, snapshotFromSample } from './input-snapshot';
export * from './resources';
export * from './ui-ownership';
