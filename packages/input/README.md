# `@forgeax/engine-input`

Deterministic per-frame input capture (`InputSnapshot`), multi-device readers (keyboard, mouse, pointer, touch gestures, gamepad), declarative actions, pointer-lock gating, and haptic feedback.

## Feature Documentation

- [Input Snapshots & Action Mapping](features/input-actions.md) (`core.input`)
- Consumer guide: [App Skill](../app/features/app-runtime.md)

## Package Responsibility

- Samples browser/host input devices once per frame into immutable `InputSnapshot` resources consumed by ECS systems on the main thread or engine worker.
- Owns pointer-lock command gating (`setPointerLockAllowed`), UI input-ownership arbitration, touch gesture recognition, and virtual axis/action bindings.
- Returns explicit structured errors for unsupported or invalid device operations.

## Public Entry Points

- `@forgeax/engine/input`: `createInputSnapshot`, `snapshotFromSample`, `diffGamepadFrame`, `InputSnapshot`, canvas input boundary, composite backend, action/axis resources, and UI ownership helpers.

## Simulation input boundary

- Gameplay systems consume engine input resources inside `Update` / `FixedUpdate`; never attach raw DOM listeners inside engine-root plugins.
- Active UI focus captures pointer and keyboard events before simulation consumers; pointer-lock requires a browser user gesture unless driven by `project play` synthetic input.

## Gamepad feedback

- Gamepad rumble / haptic commands are dispatched through the host input backend with bounded intensity (`[0, 1]`) and duration, degrading gracefully when hardware feedback is unavailable.

## Verification

- `pnpm --filter @forgeax/engine-input test`
