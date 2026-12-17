import { World } from '@forgeax/engine-ecs';
import type { AssetHandle, AssetReferenceOwner } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import type { AudioBackend, AudioPlayOptions } from '../audio-backend';
import { createSoundCuePlayer, type SoundCue } from '../sound-cue';

interface Play {
  readonly voice: number;
  readonly clip: number;
  readonly options: AudioPlayOptions;
}

/** Records what a cue asks the backend for; every other backend method is unused by cues. */
function recorder() {
  const plays: Play[] = [];
  const stops: number[] = [];
  const playing = new Set<number>();
  const audio = {
    play(voice: number, _assets: unknown, clip: number, options: AudioPlayOptions) {
      plays.push({ voice, clip, options });
      playing.add(voice);
    },
    stop(voice: number) {
      stops.push(voice);
      playing.delete(voice);
    },
  } as unknown as AudioBackend;
  return { audio, plays, stops, playing };
}

const assets = {} as AssetReferenceOwner;
const clips = (count: number) =>
  Array.from({ length: count }, (_unused, index) => (index + 1) as unknown as AssetHandle<'audio'>);

function stage(count: number, cue?: SoundCue, seed?: number) {
  const world = new World();
  const backend = recorder();
  const player = createSoundCuePlayer(world, backend.audio, assets, clips(count), cue, seed);
  return { world, player, ...backend };
}

describe('sound cue', () => {
  it('plays a flat one-shot on the sfx bus by default', () => {
    const { player, plays } = stage(1);
    expect(player.play()).toBe(true);
    expect(plays).toHaveLength(1);
    expect(plays[0]?.options).toEqual({
      loop: false,
      volume: 1,
      playbackRate: 1,
      spatialBlend: 0,
      bus: 'sfx',
    });
  });

  it('plays at a position as a 3D source', () => {
    const { player, plays } = stage(1, { bus: 'ui' });
    player.play([1, 2, 3]);
    expect(plays[0]?.options).toMatchObject({
      spatialBlend: 1,
      bus: 'ui',
      sourcePose: { positionX: 1, positionY: 2, positionZ: 3 },
    });
  });

  it('never has more voices than maxVoices, however often it is triggered', () => {
    const { world, player, plays, playing } = stage(2, { maxVoices: 3 });
    const before = world.inspect().entityCount;
    for (let frame = 0; frame < 500; frame++) player.play();
    expect(plays).toHaveLength(500);
    expect(new Set(plays.map((play) => play.voice)).size).toBe(3);
    expect(playing.size).toBe(3);
    expect(world.inspect().entityCount - before).toBe(3);
    // The oldest voice is the one restarted.
    expect(plays.slice(0, 6).map((play) => play.voice)).toEqual([
      plays[0]?.voice,
      plays[1]?.voice,
      plays[2]?.voice,
      plays[0]?.voice,
      plays[1]?.voice,
      plays[2]?.voice,
    ]);
  });

  it('drops plays inside the cooldown and accepts them after it', () => {
    const { world, player, plays } = stage(1, { cooldownSeconds: 0.25 });
    expect(player.play()).toBe(true);
    expect(player.play()).toBe(false);
    world.update(0.1).unwrap();
    expect(player.play()).toBe(false);
    world.update(0.1).unwrap();
    world.update(0.1).unwrap();
    expect(player.play()).toBe(true);
    expect(plays).toHaveLength(2);
  });

  it('uses every clip and never repeats the previous one', () => {
    const { player, plays } = stage(4);
    for (let index = 0; index < 400; index++) player.play();
    const used = plays.map((play) => play.clip);
    expect(new Set(used)).toEqual(new Set([1, 2, 3, 4]));
    for (let index = 1; index < used.length; index++) expect(used[index]).not.toBe(used[index - 1]);
    // Roughly even: each of four clips gets about a quarter.
    for (const clip of [1, 2, 3, 4])
      expect(used.filter((value) => value === clip).length).toBeGreaterThan(60);
  });

  it('keeps variation inside the declared ranges and reproduces it from the seed', () => {
    const cue = { volume: 0.8, volumeVariation: 0.25, pitchVariation: 0.1 };
    const first = stage(3, cue, 42);
    const second = stage(3, cue, 42);
    const other = stage(3, cue, 43);
    for (let index = 0; index < 200; index++) {
      first.player.play();
      second.player.play();
      other.player.play();
    }
    const summary = (plays: readonly Play[]) =>
      plays.map((play) => [play.clip, play.options.volume, play.options.playbackRate]);
    expect(summary(first.plays)).toEqual(summary(second.plays));
    expect(summary(first.plays)).not.toEqual(summary(other.plays));
    const volumes = first.plays.map((play) => play.options.volume);
    const rates = first.plays.map((play) => play.options.playbackRate ?? 1);
    expect(Math.min(...volumes)).toBeGreaterThanOrEqual(0.6);
    expect(Math.max(...volumes)).toBeLessThanOrEqual(0.8);
    expect(Math.min(...rates)).toBeGreaterThanOrEqual(0.9);
    expect(Math.max(...rates)).toBeLessThanOrEqual(1.1);
    expect(Math.max(...rates) - Math.min(...rates)).toBeGreaterThan(0.1);
  });

  it('stops its voices, and dispose returns the World to its entity count', () => {
    const { world, player, plays, stops, playing } = stage(1, { maxVoices: 2 });
    const before = world.inspect().entityCount;
    player.play();
    player.play();
    player.stop();
    expect(playing.size).toBe(0);
    expect(new Set(stops)).toEqual(new Set(plays.map((play) => play.voice)));
    player.play();
    player.dispose();
    expect(playing.size).toBe(0);
    expect(world.inspect().entityCount).toBe(before);
    expect(player.play()).toBe(false);
    player.dispose();
  });

  it('rejects a cue it cannot honour', () => {
    const world = new World();
    const { audio } = recorder();
    const make = (count: number, cue: SoundCue) => () =>
      createSoundCuePlayer(world, audio, assets, clips(count), cue);
    expect(make(0, {})).toThrow(RangeError);
    expect(make(1, { maxVoices: 0 })).toThrow(RangeError);
    expect(make(1, { maxVoices: 17 })).toThrow(RangeError);
    expect(make(1, { maxVoices: 1.5 })).toThrow(RangeError);
    expect(make(1, { volume: -1 })).toThrow(RangeError);
    expect(make(1, { pitchVariation: 0.6 })).toThrow(RangeError);
    expect(make(1, { volumeVariation: 2 })).toThrow(RangeError);
    expect(make(1, { cooldownSeconds: Number.NaN })).toThrow(RangeError);
  });
});
