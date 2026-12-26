import { openingShotRows } from './game-config.ts';

export type OpeningFrame = {
  readonly shotId: string;
  readonly position: [number, number, number];
  readonly lookAt: [number, number, number];
  readonly fade: number;
};

const ease = (value: number) => {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
};

export const openingDurationSeconds = openingShotRows.reduce((sum, shot) => sum + shot.duration_seconds, 0);

/** The DevKit input gate already certifies a presented frame after startup. */
export function canStartOpening(state: {
  visible: boolean;
  browserCanvas: boolean;
  inputState: string | undefined;
  completedFrame: { frameId: number; presentation: string } | undefined;
  frameFloor: number;
}): boolean {
  if (!state.visible || state.inputState === 'closed') return false;
  return state.inputState === 'open' || !state.browserCanvas ||
    (state.completedFrame?.presentation === 'ready' && state.completedFrame.frameId > state.frameFloor);
}

/** Timeline drives the live camera. A full fade at each cut conceals discontinuous shot positions. */
export function sampleOpening(elapsed: number): OpeningFrame | null {
  let remaining = Math.max(0, elapsed);
  for (const shot of openingShotRows) {
    if (remaining >= shot.duration_seconds) {
      remaining -= shot.duration_seconds;
      continue;
    }
    const t = ease(remaining / shot.duration_seconds);
    const mix = (a: number, b: number) => a + (b - a) * t;
    const position = shot.start_pos.map((value, i) => mix(value, shot.end_pos[i]!)) as [number, number, number];
    const lookAt = shot.start_look_at.map((value, i) => mix(value, shot.end_look_at[i]!)) as [number, number, number];
    const fadeSeconds = Math.min(shot.fade_seconds, shot.duration_seconds / 2);
    const fade = fadeSeconds > 0
      ? Math.max(1 - ease(remaining / fadeSeconds), 1 - ease((shot.duration_seconds - remaining) / fadeSeconds))
      : 0;
    return { shotId: shot.id, position, lookAt, fade };
  }
  return null;
}
