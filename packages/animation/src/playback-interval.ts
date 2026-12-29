import type { AnimationClip } from '@forgeax/engine-types';
import { AnimationPlaybackError } from './errors';

export interface PlaybackInterval {
  readonly clip: AnimationClip;
  readonly clipHandle: number;
  readonly slot: number;
  readonly from: number;
  readonly to: number;
  readonly looping: boolean;
  readonly advance: number;
}

export function playbackInterval(
  clip: AnimationClip,
  clipHandle: number,
  slot: number,
  time: number,
  delta: number,
  looping: boolean,
): PlaybackInterval {
  const from = sampleTime(time, clip.duration, looping);
  const to = playbackEnd(slot, time, delta, from, clip.duration, looping);
  return { clip, clipHandle, slot, from, to, looping, advance: delta };
}

/** Advance an unobserved slot with exactly the same validation and boundary rules. */
export function advanceSampleTime(
  slot: number,
  time: number,
  delta: number,
  duration: number,
  looping: boolean,
): number {
  const from = sampleTime(time, duration, looping);
  const end = playbackEnd(slot, time, delta, from, duration, looping);
  return looping ? sampleTime(end, duration, true) : end;
}

function playbackEnd(
  slot: number,
  time: number,
  delta: number,
  from: number,
  duration: number,
  looping: boolean,
): number {
  if (
    !Number.isFinite(time) ||
    !Number.isFinite(delta) ||
    !Number.isFinite(time + delta) ||
    !Number.isFinite(duration) ||
    duration < 0
  ) {
    throw new AnimationPlaybackError('animation-playback-invalid', {
      reason: 'finite clocks and non-negative duration required',
      slot,
    });
  }
  const to =
    duration === 0
      ? from
      : looping
        ? snapDurationBoundary(from + delta, duration)
        : sampleTime(from + delta, duration, false);
  if (!Number.isSafeInteger(Math.floor(to / (duration || 1)))) {
    throw new AnimationPlaybackError('animation-playback-invalid', {
      reason: 'cycle count exceeds integer precision',
      slot,
    });
  }
  return to;
}

export function sampleTime(time: number, duration: number, looping: boolean): number {
  if (duration <= 0) return 0;
  const clock = snapDurationBoundary(time, duration);
  if (!looping) return Math.max(0, Math.min(duration, clock));
  const phase = clock % duration;
  return phase < 0 ? phase + duration : phase;
}

// Canonicalize a duration boundary within one clock ulp, including accumulated
// decimal steps such as ten 0.1-second updates. Mid-clip keys are never snapped.
function snapDurationBoundary(time: number, duration: number): number {
  if (time === 0 || time === duration) return time;
  const boundary = Math.round(time / duration) * duration;
  return Math.abs(time - boundary) <= Number.EPSILON * Math.abs(time) ? boundary : time;
}
