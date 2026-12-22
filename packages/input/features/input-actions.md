# Input Snapshots & Action Mapping

## Overview

`@forgeax/engine/input` samples keyboard, mouse, touch, pointer-lock, XR, and gamepad hardware once at frame start into a frozen `InputSnapshot` ECS resource so gameplay systems never install DOM listeners and remain deterministic across single-thread and Worker execution.

## Minimal Usage

```ts
import { defineSystem, Update } from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY } from '@forgeax/engine/input';

export const readInputSystem = defineSystem({
  name: 'game/read-input',
  queries: [],
  fn: (world) => {
    const input = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
    if (!input.ok) return;
    const forward = input.value.keyboard.downCode('KeyW');
    const lookX = input.value.mouse.pointerLocked ? input.value.mouse.movementDelta.x : 0;
    void [forward, lookX];
  },
});
void Update;
```

## Parameters & Defaults

| Surface | Behavior / Default | Intuition |
|:--|:--|:--|
| `INPUT_SNAPSHOT_RESOURCE_KEY` | Frozen per-frame `InputSnapshot` | Read `keyboard.downCode('KeyW')` / `down(...)`, `mouse.movementDelta`, `mouse.wheelDelta`, `mouse.button(0)`, `mouse.pointerLocked`, `touches`, `gamepads` |
| `installInputMap(world, map)` | Action & axis mapping | Declare controls once (physical key `{ type: 'code', code: 'KeyW' }`, gamepad, `virtualAxis`/`virtualButton`) and read `input.action(name)` / `input.getVector(...)` |
| `gameHost.virtualControls` | On-screen touch bridge | Frontend UI writes `setAxis`, `addAxis`, `setButton`, `reset` directly into Engine input actions without custom `MessagePort` protocols |
| `gameHost.setPointerLockAllowed(bool)` | Defaults `true` | Gate from Engine realm; browser acquires lock on the next trusted canvas click; `app-pointer-lock-failed` is recoverable |
| `GAMEPAD_FEEDBACK_KEY` (`GamepadFeedback`) | Dual-rumble haptics | Read `feedbackTarget` / `dualRumble` from frozen gamepad snapshot and submit bounded rumble requests |

## Limits & Diagnostics

- Consume `mouse.movementDelta` and fire buttons only while `mouse.pointerLocked` in FPS/mouse-look games; the click that acquires the lock is not a shot.
- Treat `pointerLocked` turning `false` (Esc, blur, tab switch) as pause and close the gate briefly (~1 s) because browsers reject immediate re-lock after Esc.
- Hide desktop touch overlays unless the last active pointer was touch so transparent touch pads do not swallow canvas lock clicks.
- Order gameplay input systems `after: [InputFrameStartScan]`; never read DOM `window` events directly in Engine Worker code.
- See `packages/input/README.md` and `packages/engine/examples/app-takeoff.ts`.
