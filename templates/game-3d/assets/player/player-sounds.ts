import type { GameHost } from '@forgeax/engine/app';
import { AUDIO_ENGINE_RESOURCE_KEY, createSoundCuePlayer, type SoundCuePlayer } from '@forgeax/engine/audio';
import { EngineContent } from '@forgeax/engine/content';
import type { World } from '@forgeax/engine/ecs';

export interface PlayerSounds {
  readonly jump: SoundCuePlayer;
  readonly land: SoundCuePlayer;
  readonly confirm: SoundCuePlayer;
}

/**
 * Movement and feedback sounds as cues over the Engine Content starter set. A cue
 * varies pitch a little, drops triggers inside its cooldown and reuses a fixed number
 * of voices, so calling `play()` from gameplay code is always safe. Swap a clip by
 * loading your own audio asset in place of an `EngineContent.sounds` entry.
 * Returns undefined when the host has no audio.
 */
export async function* installPlayerSounds(
  world: World,
  host: GameHost,
): AsyncGenerator<() => void, PlayerSounds | undefined, void> {
  if (!world.hasResource(AUDIO_ENGINE_RESOURCE_KEY)) return undefined;
  const audio = world.getResource(AUDIO_ENGINE_RESOURCE_KEY);
  const { assets } = host;
  const [jump, land, confirm] = (await assets.loadMany(
    [EngineContent.sounds.jump, EngineContent.sounds.land, EngineContent.sounds.confirm], 'audio',
  )).unwrap();
  yield () => {
    const releases = [jump, land, confirm].map((clip) => assets.release(clip));
    for (const release of releases) release.unwrap();
  };
  const sounds: PlayerSounds = {
    jump: createSoundCuePlayer(world, audio, assets, [jump], { volume: 0.4, pitchVariation: 0.06, maxVoices: 2 }),
    land: createSoundCuePlayer(world, audio, assets, [land], { volume: 0.5, pitchVariation: 0.08, cooldownSeconds: 0.15, maxVoices: 2 }),
    confirm: createSoundCuePlayer(world, audio, assets, [confirm], { volume: 0.55, maxVoices: 1 }),
  };
  yield () => { for (const cue of Object.values(sounds)) cue.dispose(); };
  return sounds;
}

/**
 * Turns the grounded flag of each fixed step into jump and land cues: leaving the
 * ground while rising is a jump, regaining it is a landing. The spawn drop is silent.
 */
export function createGroundSounds(
  sounds: PlayerSounds | undefined,
): (grounded: boolean, rising: boolean) => void {
  let wasGrounded = false;
  let landedOnce = false;
  return (grounded, rising) => {
    if (wasGrounded && !grounded && rising) sounds?.jump.play();
    if (!wasGrounded && grounded && landedOnce) sounds?.land.play();
    landedOnce ||= grounded;
    wasGrounded = grounded;
  };
}
