import type { PlayerActionState } from '../contracts/combat-contract.ts';
import { HUNTER_BIND } from '../contracts/hunter-bind.ts';
import { SoulsAnimBlender } from './anim-blender.ts';
import { PLAYER_ACTION_CLIPS } from './anim-clips.ts';
import { retargetHunter, type HunterPose } from './hunter-pose.ts';

export interface HunterTrack {
  node: number;
  property: 'translation' | 'rotation';
  times: Float32Array;
  values: Float32Array;
}
export interface HunterClip {
  state: PlayerActionState;
  duration: number;
  loop: boolean;
  tracks: HunterTrack[];
}
export const HUNTER_ACTIONS = Object.keys(PLAYER_ACTION_CLIPS) as PlayerActionState[];
const speedOf = (s: PlayerActionState) =>
  s === 'walk' ? 1.55 : s === 'guard_walk' ? 1.15 : s === 'jog' ? 3.3 : s === 'sprint' ? 6.75 : 0;
/** Bake the gameplay solver for interchange. The live controller still evaluates directional
 * locomotion, cross-fades, hitstop and cloth from real input rather than playing this fixed take. */
export function sampleHunterTake(state: PlayerActionState) {
  const clip = PLAYER_ACTION_CLIPS[state],
    n = Math.max(2, Math.ceil(clip.durationSec * 60));
  const times = Array.from(
    new Set(
      [
        0,
        clip.durationSec,
        ...Array.from({ length: n - 1 }, (_, i) => ((i + 1) * clip.durationSec) / n),
        ...clip.keyframes.map((k) => clip.durationSec * k.t),
      ].map((t) => Math.round(t * 1e7) / 1e7),
    ),
  ).sort((a, b) => a - b);
  const blender = new SoulsAnimBlender();
  blender.reset(state);
  const speed = speedOf(state);
  const step = (phase: number, dt: number) =>
    retargetHunter(
      blender.update({
        actionState: state,
        actionPhase01: phase,
        dtSec: dt,
        crossFadeSec: 0,
        speedMps: speed,
        localVelZ: speed,
        rootPos: [0, 0, 0],
        rootYawRad: 0,
      }),
      state,
      phase,
    );
  if (clip.loop) {
    for (let i = 0; i < 120; i++) step(0, 1 / 60);
  }
  const poses = times.map((t, i) =>
    step(Math.min(1, t / clip.durationSec), i ? t - times[i - 1] : 0),
  );
  if (clip.loop) poses[poses.length - 1] = poses[0];
  return { times, poses };
}
function track(poses: HunterPose[], times: number[], node: number, rot: boolean): HunterTrack {
  const rows = poses.map((p) => {
    const t = node === HUNTER_BIND.length ? p.swordInHand : p.local[node];
    return [...(rot ? t.rot : t.pos)];
  });
  if (rot)
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1],
        b = rows[i];
      if (a.reduce((r, x, k) => r + x * b[k], 0) < 0) for (let k = 0; k < 4; k++) b[k] = -b[k];
    }
  const constant = rows.every((r) => r.every((n, k) => Math.abs(n - rows[0][k]) < 1e-7));
  // Remove redundant keys with a tight component-wise bound, retaining exact frame-time endpoints.
  const kept = [0],
    dim = rot ? 4 : 3,
    tol = rot ? 0.00013 : 0.000035;
  function split(a: number, b: number) {
    let max = 0,
      idx = -1;
    for (let i = a + 1; i < b; i++) {
      const t = (times[i] - times[a]) / (times[b] - times[a]);
      let err = 0,
        mag = 0;
      const interp = rows[a].map((n, k) => n + (rows[b][k] - n) * t);
      if (rot) {
        mag = Math.hypot(...interp) || 1;
        for (let k = 0; k < 4; k++) interp[k] /= mag;
      }
      for (let k = 0; k < dim; k++) err = Math.max(err, Math.abs(interp[k] - rows[i][k]));
      if (err > max) {
        max = err;
        idx = i;
      }
    }
    if (max > tol) {
      split(a, idx);
      kept.push(idx);
      split(idx, b);
    }
  }
  if (!constant) {
    split(0, times.length - 1);
    kept.push(times.length - 1);
  }
  return {
    node,
    property: rot ? 'rotation' : 'translation',
    times: Float32Array.from(kept, (i) => times[i]),
    values: Float32Array.from(kept.flatMap((i) => rows[i])),
  };
}
export function bakeHunterClip(state: PlayerActionState): HunterClip {
  const spec = PLAYER_ACTION_CLIPS[state],
    { poses, times } = sampleHunterTake(state),
    tracks: HunterTrack[] = [];
  for (let i = 0; i <= HUNTER_BIND.length; i++) {
    tracks.push(track(poses, times, i, false), track(poses, times, i, true));
  }
  return { state, duration: spec.durationSec, loop: spec.loop, tracks };
}
