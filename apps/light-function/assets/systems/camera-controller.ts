import { defineSystem, Time, Update, type EntityHandle, type World } from '@forgeax/engine/ecs';
import {
  INPUT_SNAPSHOT_RESOURCE_KEY,
  InputFrameStartScan,
  type InputSnapshot,
} from '@forgeax/engine/input';
import { Camera } from '@forgeax/engine/render';
import { PropagateTransforms, resetTransformInterpolation, setTransformLookAt } from '@forgeax/engine/scene';
import {
  CAMERA_PRESETS,
  DEFAULT_CAMERA_ID,
  getCameraPreset,
  type CameraPresetId,
} from '../shared/scene-layout.ts';

const DEG_TO_RAD = Math.PI / 180;
const MIN_PITCH = -1.42;
const MAX_PITCH = 1.42;
const MIN_DISTANCE = 1.2;
const MAX_DISTANCE = 48.0;
const ORBIT_SENSITIVITY = 0.0055;
const ZOOM_STEP_FACTOR = 0.12;
const FLY_SPEED_MPS = 5.6;
const FLY_BOOST_MULTIPLIER = 2.2;
const TRANSITION_DURATION_SEC = 0.65;

const DIGIT_KEYS: readonly { readonly codes: readonly [string, string]; readonly id: CameraPresetId }[] = [
  { codes: ['Digit1', 'Numpad1'], id: 'cam1' },
  { codes: ['Digit2', 'Numpad2'], id: 'cam2' },
  { codes: ['Digit3', 'Numpad3'], id: 'cam3' },
  { codes: ['Digit4', 'Numpad4'], id: 'cam4' },
  { codes: ['Digit5', 'Numpad5'], id: 'cam5' },
  { codes: ['Digit6', 'Numpad6'], id: 'cam6' },
];

type MutableVec3 = [number, number, number];

interface CameraTransition {
  readonly fromEye: readonly [number, number, number];
  readonly fromTarget: readonly [number, number, number];
  readonly fromFovRad: number;
  readonly toEye: readonly [number, number, number];
  readonly toTarget: readonly [number, number, number];
  readonly toFovRad: number;
  readonly presetId: CameraPresetId;
  elapsed: number;
}

export interface CameraControllerHandle {
  readonly selectPreset: (presetId: CameraPresetId, instant?: boolean) => void;
  readonly setPose: (
    position: readonly [number, number, number],
    target: readonly [number, number, number],
    fovDeg?: number,
  ) => void;
  readonly getActiveCamera: () => CameraPresetId | 'free';
  readonly getLastPreset: () => CameraPresetId;
  readonly getPosition: () => readonly [number, number, number];
  readonly getTarget: () => readonly [number, number, number];
  readonly dispose: () => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function sphericalFromEyeTarget(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): { yaw: number; pitch: number; distance: number } {
  const dx = eye[0] - target[0];
  const dy = eye[1] - target[1];
  const dz = eye[2] - target[2];
  const distance = Math.max(MIN_DISTANCE, Math.hypot(dx, dy, dz));
  const yaw = Math.atan2(dx, dz);
  const pitch = clamp(Math.asin(clamp(dy / distance, -1, 1)), MIN_PITCH, MAX_PITCH);
  return { yaw, pitch, distance };
}

function eyeFromSpherical(
  target: readonly [number, number, number],
  yaw: number,
  pitch: number,
  distance: number,
  out: MutableVec3,
): void {
  const cosPitch = Math.cos(pitch);
  out[0] = target[0] + Math.sin(yaw) * cosPitch * distance;
  out[1] = target[1] + Math.sin(pitch) * distance;
  out[2] = target[2] + Math.cos(yaw) * cosPitch * distance;
}

/**
 * Courtyard camera controller:
 * - 6 guided presets (Cam 1..Cam 6) with smooth cubic ease or instant snap
 * - Keyboard shortcuts 1..6 (Digit1..Digit6 / Numpad1..Numpad6)
 * - Free orbit (left or right mouse drag) + scroll wheel zoom
 * - Free fly (WASD horizontal/forward + Q/E down/up + Shift boost)
 */
export function installCameraController(
  world: World,
  cameraEntity: EntityHandle,
  onShortcutToggleFixtures?: () => void,
  onShortcutToggleGyro?: () => void,
): CameraControllerHandle {
  const initialPreset = getCameraPreset(DEFAULT_CAMERA_ID);
  const eye: MutableVec3 = [
    initialPreset.position[0],
    initialPreset.position[1],
    initialPreset.position[2],
  ];
  const target: MutableVec3 = [
    initialPreset.target[0],
    initialPreset.target[1],
    initialPreset.target[2],
  ];
  let fovRad = initialPreset.fovDeg * DEG_TO_RAD;
  let { yaw, pitch, distance } = sphericalFromEyeTarget(eye, target);
  let activeCamera: CameraPresetId | 'free' = DEFAULT_CAMERA_ID;
  let lastPreset: CameraPresetId = DEFAULT_CAMERA_ID;
  let transition: CameraTransition | undefined;

  let prevDragActive = false;
  let prevMouseX = 0;
  let prevMouseY = 0;

  const applyCameraState = (resetInterp: boolean) => {
    setTransformLookAt(world, cameraEntity, eye, target).unwrap();
    if (resetInterp) {
      resetTransformInterpolation(world, cameraEntity);
    }
    const camResult = world.get(cameraEntity, Camera);
    if (camResult.ok && Math.abs(camResult.value.fov - fovRad) > 1e-4) {
      world.set(cameraEntity, Camera, { fov: fovRad }).unwrap();
    }
  };

  const selectPreset = (presetId: CameraPresetId, instant = false) => {
    const preset = getCameraPreset(presetId);
    lastPreset = preset.id;
    activeCamera = preset.id;
    const toFovRad = preset.fovDeg * DEG_TO_RAD;
    if (instant) {
      transition = undefined;
      eye[0] = preset.position[0];
      eye[1] = preset.position[1];
      eye[2] = preset.position[2];
      target[0] = preset.target[0];
      target[1] = preset.target[1];
      target[2] = preset.target[2];
      fovRad = toFovRad;
      const spherical = sphericalFromEyeTarget(eye, target);
      yaw = spherical.yaw;
      pitch = spherical.pitch;
      distance = spherical.distance;
      applyCameraState(true);
      return;
    }
    transition = {
      fromEye: [eye[0], eye[1], eye[2]],
      fromTarget: [target[0], target[1], target[2]],
      fromFovRad: fovRad,
      toEye: preset.position,
      toTarget: preset.target,
      toFovRad,
      presetId: preset.id,
      elapsed: 0,
    };
  };

  const setPose = (
    nextPos: readonly [number, number, number],
    nextTarget: readonly [number, number, number],
    nextFovDeg?: number,
  ) => {
    transition = undefined;
    activeCamera = 'free';
    eye[0] = nextPos[0];
    eye[1] = nextPos[1];
    eye[2] = nextPos[2];
    target[0] = nextTarget[0];
    target[1] = nextTarget[1];
    target[2] = nextTarget[2];
    if (nextFovDeg !== undefined && Number.isFinite(nextFovDeg) && nextFovDeg > 5 && nextFovDeg < 140) {
      fovRad = nextFovDeg * DEG_TO_RAD;
    }
    const spherical = sphericalFromEyeTarget(eye, target);
    yaw = spherical.yaw;
    pitch = spherical.pitch;
    distance = spherical.distance;
    applyCameraState(true);
  };

  // Ensure initial pose & FOV match Cam 1 deterministically on frame 0.
  applyCameraState(true);

  const handleShortcuts = (keyboard: InputSnapshot['keyboard']) => {
    // Keyboard camera preset shortcuts 1..6 (also works with Numpad1..Numpad6)
    for (const binding of DIGIT_KEYS) {
      if (keyboard.justPressedCode(binding.codes[0]) || keyboard.justPressedCode(binding.codes[1])) {
        selectPreset(binding.id, false);
        break;
      }
    }

    if (keyboard.justPressedCode('KeyF')) {
      onShortcutToggleFixtures?.();
    }
    if (keyboard.justPressedCode('KeyP')) {
      onShortcutToggleGyro?.();
    }
  };

  const applyManualInput = (
    dragDx: number,
    dragDy: number,
    wheelDelta: number,
    moveForward: number,
    moveRight: number,
    moveUp: number,
    speed: number,
  ): boolean => {
    const hasManualInput =
      Math.abs(dragDx) > 0.001 ||
      Math.abs(dragDy) > 0.001 ||
      wheelDelta !== 0 ||
      moveForward !== 0 ||
      moveRight !== 0 ||
      moveUp !== 0;
    if (!hasManualInput) return false;

    transition = undefined;
    activeCamera = 'free';

    if (Math.abs(dragDx) > 0.001 || Math.abs(dragDy) > 0.001) {
      yaw -= dragDx * ORBIT_SENSITIVITY;
      pitch = clamp(pitch + dragDy * ORBIT_SENSITIVITY, MIN_PITCH, MAX_PITCH);
    }

    if (wheelDelta !== 0) {
      const factor = Math.pow(1 + ZOOM_STEP_FACTOR, wheelDelta);
      distance = clamp(distance * factor, MIN_DISTANCE, MAX_DISTANCE);
    }

    eyeFromSpherical(target, yaw, pitch, distance, eye);

    if (moveForward !== 0 || moveRight !== 0 || moveUp !== 0) {
      // Camera forward & right basis derived from current eye -> target vector
      let fwdX = target[0] - eye[0];
      let fwdY = target[1] - eye[1];
      let fwdZ = target[2] - eye[2];
      const fwdLen = Math.max(1e-5, Math.hypot(fwdX, fwdY, fwdZ));
      fwdX /= fwdLen;
      fwdY /= fwdLen;
      fwdZ /= fwdLen;

      // Right = normalize(cross(forward, worldUp))
      let rightX = -fwdZ;
      let rightZ = fwdX;
      const rightLen = Math.max(1e-5, Math.hypot(rightX, rightZ));
      rightX /= rightLen;
      rightZ /= rightLen;

      const stepX = (fwdX * moveForward + rightX * moveRight) * speed;
      const stepY = (fwdY * moveForward + moveUp) * speed;
      const stepZ = (fwdZ * moveForward + rightZ * moveRight) * speed;

      eye[0] += stepX;
      eye[1] = Math.max(0.25, eye[1] + stepY);
      eye[2] += stepZ;
      target[0] += stepX;
      target[1] += stepY;
      target[2] += stepZ;

      const updated = sphericalFromEyeTarget(eye, target);
      yaw = updated.yaw;
      pitch = updated.pitch;
      distance = updated.distance;
    }

    applyCameraState(false);
    return true;
  };

  const systemToken = defineSystem({
    name: 'courtyard-camera-controller',
    after: [InputFrameStartScan],
    before: [PropagateTransforms],
    queries: [],
    fn: () => {
      const time = world.getResource(Time);
      const dt = Math.min(0.1, Math.max(0, time.unscaledDelta || time.delta));
      const input = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);

      handleShortcuts(input.keyboard);

      // Free orbit via left-drag or right-drag on canvas
      const dragActive = input.mouse.button(0) || input.mouse.button(2);
      let dragDx = 0;
      let dragDy = 0;
      if (dragActive && !input.focusReset) {
        if (input.mouse.movementDelta.x !== 0 || input.mouse.movementDelta.y !== 0) {
          dragDx = input.mouse.movementDelta.x;
          dragDy = input.mouse.movementDelta.y;
        } else if (prevDragActive && input.mouse.position !== undefined) {
          dragDx = input.mouse.position.x - prevMouseX;
          dragDy = input.mouse.position.y - prevMouseY;
        }
      }
      prevDragActive = dragActive && !input.focusReset;
      if (input.mouse.position !== undefined) {
        prevMouseX = input.mouse.position.x;
        prevMouseY = input.mouse.position.y;
      }

      // Mouse wheel zoom
      const wheelDelta = input.mouse.wheelDelta;

      // WASD / QE fly input
      const moveForward =
        Number(input.keyboard.downCode('KeyW') || input.keyboard.downCode('ArrowUp')) -
        Number(input.keyboard.downCode('KeyS') || input.keyboard.downCode('ArrowDown'));
      const moveRight =
        Number(input.keyboard.downCode('KeyD') || input.keyboard.downCode('ArrowRight')) -
        Number(input.keyboard.downCode('KeyA') || input.keyboard.downCode('ArrowLeft'));
      const moveUp =
        Number(input.keyboard.downCode('KeyE')) - Number(input.keyboard.downCode('KeyQ'));
      const boost =
        input.keyboard.downCode('ShiftLeft') || input.keyboard.downCode('ShiftRight')
          ? FLY_BOOST_MULTIPLIER
          : 1.0;

      const speed = FLY_SPEED_MPS * boost * dt;
      if (applyManualInput(dragDx, dragDy, wheelDelta, moveForward, moveRight, moveUp, speed)) {
        return;
      }

      if (transition !== undefined) {
        transition.elapsed += dt;
        const progress = clamp(transition.elapsed / TRANSITION_DURATION_SEC, 0, 1);
        const eased = easeInOutCubic(progress);
        eye[0] = lerp(transition.fromEye[0], transition.toEye[0], eased);
        eye[1] = lerp(transition.fromEye[1], transition.toEye[1], eased);
        eye[2] = lerp(transition.fromEye[2], transition.toEye[2], eased);
        target[0] = lerp(transition.fromTarget[0], transition.toTarget[0], eased);
        target[1] = lerp(transition.fromTarget[1], transition.toTarget[1], eased);
        target[2] = lerp(transition.fromTarget[2], transition.toTarget[2], eased);
        fovRad = lerp(transition.fromFovRad, transition.toFovRad, eased);
        const updated = sphericalFromEyeTarget(eye, target);
        yaw = updated.yaw;
        pitch = updated.pitch;
        distance = updated.distance;
        if (progress >= 1) {
          activeCamera = transition.presetId;
          transition = undefined;
        }
        applyCameraState(false);
      }
    },
  });

  world.addSystem(Update, systemToken).unwrap();

  return {
    selectPreset,
    setPose,
    getActiveCamera: () => activeCamera,
    getLastPreset: () => lastPreset,
    getPosition: () => [
      Math.round(eye[0] * 100) / 100,
      Math.round(eye[1] * 100) / 100,
      Math.round(eye[2] * 100) / 100,
    ],
    getTarget: () => [
      Math.round(target[0] * 100) / 100,
      Math.round(target[1] * 100) / 100,
      Math.round(target[2] * 100) / 100,
    ],
    dispose: () => {
      world.removeSystem(Update, systemToken).unwrap();
    },
  };
}

export { CAMERA_PRESETS };
