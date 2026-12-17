// @forgeax/engine-audio -- sound cues: one-shot game sounds with variation,
// a cooldown and a bounded voice pool, on top of AudioBackend.play.
//
// A cue owns up to `maxVoices` voice entities and reuses them in turn, so a sound
// triggered every frame cannot grow the number of playing sources: the oldest
// voice is restarted. Works unchanged against the Host backend and the Engine
// Worker intent backend.

import { type EntityHandle, Time, type World } from '@forgeax/engine-ecs';
import type { AssetHandle, AssetReferenceOwner } from '@forgeax/engine-types';
import type { AudioBackend, BusName } from './audio-backend';

/** Saved author data of one cue; clips are loaded separately through the asset owner. */
export interface SoundCue {
  /** Linear gain of every play; default 1. */
  readonly volume?: number;
  /** Each play scales volume by a random factor in `[1 - v, 1]`; 0..1, default 0. */
  readonly volumeVariation?: number;
  /** Each play picks a playback rate in `[1 - v, 1 + v]`; 0..0.5, default 0. */
  readonly pitchVariation?: number;
  /** Plays requested sooner than this after the last accepted one are dropped; default 0. */
  readonly cooldownSeconds?: number;
  /** Sources this cue may have playing at once, 1..16; default 4. */
  readonly maxVoices?: number;
  /** Default `'sfx'`. */
  readonly bus?: BusName;
}

export interface SoundCuePlayer {
  /**
   * Play the cue once: flat without a position, 3D at `position` with one. Returns
   * false when the cooldown dropped the request.
   */
  play(position?: readonly [number, number, number]): boolean;
  /** Stop every voice of this cue. */
  stop(): void;
  /** Stop and despawn the cue's voices. The clips stay owned by the caller. */
  dispose(): void;
}

export const SOUND_CUE_LIMITS = { voices: 16, clips: 32 } as const;

const inRange = (value: number, low: number, high: number) => value >= low && value <= high;

/**
 * Create a player for one cue from clips the caller has loaded.
 *
 * ```ts
 * const clips = (await host.assets.loadMany([guidA, guidB], 'audio')).unwrap();
 * const footstep = createSoundCuePlayer(world, audio, host.assets, clips, {
 *   pitchVariation: 0.08, cooldownSeconds: 0.12,
 * });
 * footstep.play([x, y, z]);
 * ```
 *
 * With several clips a play never repeats the previous clip. Variation is drawn
 * from a generator seeded per player, so a replayed session sounds the same.
 */
export function createSoundCuePlayer(
  world: World,
  audio: AudioBackend,
  assets: AssetReferenceOwner,
  clips: readonly AssetHandle<'audio'>[],
  cue: SoundCue = {},
  seed = 1,
): SoundCuePlayer {
  const volume = cue.volume ?? 1;
  const volumeVariation = cue.volumeVariation ?? 0;
  const pitchVariation = cue.pitchVariation ?? 0;
  const cooldown = cue.cooldownSeconds ?? 0;
  const maxVoices = cue.maxVoices ?? 4;
  const bus = cue.bus ?? 'sfx';
  if (!inRange(clips.length, 1, SOUND_CUE_LIMITS.clips))
    throw new RangeError(`A sound cue needs 1 to ${SOUND_CUE_LIMITS.clips} clips`);
  if (!Number.isInteger(maxVoices) || !inRange(maxVoices, 1, SOUND_CUE_LIMITS.voices))
    throw new RangeError(
      `Sound cue maxVoices must be an integer from 1 to ${SOUND_CUE_LIMITS.voices}`,
    );
  if (!(volume >= 0) || !inRange(volumeVariation, 0, 1) || !inRange(pitchVariation, 0, 0.5))
    throw new RangeError('Sound cue volume, volumeVariation or pitchVariation is out of range');
  if (!(cooldown >= 0)) throw new RangeError('Sound cue cooldownSeconds must be zero or more');

  const voices: EntityHandle[] = [];
  let nextVoice = 0;
  let lastClip = -1;
  let lastPlayed = Number.NEGATIVE_INFINITY;
  let disposed = false;
  let state = seed >>> 0 || 1;
  /** xorshift32 in [0, 1). */
  const random = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
  const pickClip = () => {
    if (clips.length === 1) return 0;
    // Draw among the other clips so the previous one never repeats.
    const draw = Math.floor(random() * (clips.length - (lastClip < 0 ? 0 : 1)));
    return lastClip >= 0 && draw >= lastClip ? draw + 1 : draw;
  };
  const stop = () => {
    for (const voice of voices) audio.stop(voice);
  };

  return {
    play(position) {
      if (disposed) return false;
      const now = world.getResource(Time).elapsed;
      if (now - lastPlayed < cooldown) return false;
      lastPlayed = now;
      let voice = voices[nextVoice];
      if (voice === undefined) {
        voice = world.spawn().unwrap();
        voices.push(voice);
      }
      nextVoice = (nextVoice + 1) % maxVoices;
      lastClip = pickClip();
      audio.play(voice, assets, clips[lastClip] as AssetHandle<'audio'>, {
        loop: false,
        volume: volume * (1 - volumeVariation * random()),
        playbackRate: 1 + pitchVariation * (random() * 2 - 1),
        spatialBlend: position === undefined ? 0 : 1,
        bus,
        ...(position === undefined
          ? {}
          : {
              sourcePose: {
                positionX: position[0],
                positionY: position[1],
                positionZ: position[2],
                forwardX: 0,
                forwardY: 0,
                forwardZ: -1,
              },
            }),
      });
      return true;
    },
    stop,
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      for (const voice of voices) world.despawn(voice).unwrap();
      voices.length = 0;
    },
  };
}
