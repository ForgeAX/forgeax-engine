import { defineResource } from '@forgeax/engine-ecs';
import type { GamepadFeedback } from './gamepad-feedback';
import type { InputBackend, InputSnapshot } from './input-snapshot';

export const INPUT_SNAPSHOT_RESOURCE_KEY =
  /* @__PURE__ */ defineResource<InputSnapshot>('InputSnapshot');

export const INPUT_BACKEND_KEY = /* @__PURE__ */ defineResource<InputBackend>('InputBackend');

export const GAMEPAD_FEEDBACK_KEY =
  /* @__PURE__ */ defineResource<GamepadFeedback>('GamepadFeedback');
