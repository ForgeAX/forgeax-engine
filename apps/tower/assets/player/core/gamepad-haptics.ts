import type { GamepadFeedback, GamepadFeedbackTarget, GamepadRumble } from '@forgeax/engine/input';
import type { ActiveInputDevice } from '../contracts/combat-contract.ts';
import { GAMEPAD_SLOT_COUNT } from './gamepad-adapter.ts';

function preset(priority: number, strongMagnitude: number, weakMagnitude: number, durationMs: number) {
  const effect: GamepadRumble = Object.freeze({ strongMagnitude, weakMagnitude, durationMs });
  return { priority, effect } as const;
}

const PRESETS = {
  light_hit: preset(2, 0.28, 0.42, 75),
  heavy_hit: preset(3, 0.62, 0.55, 130),
  charge_release: preset(4, 0.78, 0.70, 165),
  guard_clang: preset(3, 0.38, 0.68, 95),
  guard_break: preset(5, 0.85, 0.55, 210),
  player_hurt: preset(3, 0.55, 0.35, 120),
  player_death: preset(5, 0.90, 0.40, 280),
  estus_drink: preset(1, 0.12, 0.26, 90),
} as const;

export type GamepadHapticKind = keyof typeof PRESETS;

/** Cooldown belongs to a physical attachment, not to a reusable slot number. */
export class GamepadHapticsDriver {
  private feedback?: GamepadFeedback;
  private readonly targets = new Array<GamepadFeedbackTarget | undefined>(GAMEPAD_SLOT_COUNT);
  private readonly untilMs = new Float64Array(GAMEPAD_SLOT_COUNT);
  private readonly priorities = new Uint8Array(GAMEPAD_SLOT_COUNT);
  private clockMs = 0;

  beginFrame(feedback: GamepadFeedback | undefined, dtSec: number): void {
    if (feedback !== this.feedback) this.untilMs.fill(0);
    this.feedback = feedback;
    feedback?.readResults();
    this.clockMs += Math.max(0, dtSec) * 1000;
  }

  play(kind: GamepadHapticKind, device: ActiveInputDevice, target: GamepadFeedbackTarget | undefined, dualRumble: boolean): void {
    if (device !== 'gamepad' || !target || !dualRumble || !this.feedback) return;
    const slot = target.index;
    if (!Number.isInteger(slot) || slot < 0 || slot >= GAMEPAD_SLOT_COUNT) return;
    const { priority, effect } = PRESETS[kind];
    const prev = this.targets[slot];
    if (this.clockMs < this.untilMs[slot] && priority <= this.priorities[slot]
      && prev?.generation === target.generation && prev.attachment === target.attachment) return;
    if (this.feedback.play(target, effect).ok) {
      this.targets[slot] = target;
      this.priorities[slot] = priority;
      this.untilMs[slot] = this.clockMs + effect.durationMs;
    }
  }
}
