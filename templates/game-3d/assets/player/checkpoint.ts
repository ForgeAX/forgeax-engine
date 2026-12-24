import { defineGameSaveFormat, type GameChannelPublisher, type GameHost } from '@forgeax/engine/app';
import { AUDIO_ENGINE_RESOURCE_KEY, type SoundCuePlayer } from '@forgeax/engine/audio';
import type { EntityHandle, World } from '@forgeax/engine/ecs';
import { PhysicsWorldResource } from '@forgeax/engine/physics';
import { Transform } from '@forgeax/engine/scene';
import type { Game3dPlayerService, PlayerHudCommand, PlayerHudState } from '../shared/player-protocol.ts';

const slot = 'checkpoint';

interface Checkpoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly pitch: number;
}

/**
 * The checkpoint's stored shape. To change it, raise `version`, describe the new
 * shape and add `migrations: { 1: (old) => ... }` so existing saves still load.
 */
const CheckpointSave = defineGameSaveFormat<Checkpoint>({
  version: 1,
  schema: {
    type: 'object',
    required: ['x', 'y', 'z', 'yaw', 'pitch'],
    properties: {
      x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' },
      yaw: { type: 'number' }, pitch: { type: 'number' },
    },
  },
});

/** The game owns checkpoint semantics, including when a live physics body can be moved. */
export async function* installCheckpoint(
  world: World,
  host: GameHost,
  player: Game3dPlayerService,
  musicGuid: string,
  confirm: SoundCuePlayer | undefined,
  hud: GameChannelPublisher<PlayerHudState, PlayerHudCommand> | undefined,
  report: (status: string) => void,
): AsyncGenerator<() => void, () => void, void> {
  const { assets, saves } = host;
  const audio = world.hasResource(AUDIO_ENGINE_RESOURCE_KEY) ? world.getResource(AUDIO_ENGINE_RESOURCE_KEY) : undefined;
  if (audio !== undefined) {
    const [music] = (await assets.loadMany([musicGuid], 'audio')).unwrap();
    yield () => assets.release(music).unwrap();
    let musicVoice: EntityHandle | undefined;
    yield () => {
      if (musicVoice !== undefined) {
        audio.stop(musicVoice);
        world.despawn(musicVoice).unwrap();
      }
    };
    musicVoice = world.spawn().unwrap();
    audio.play(musicVoice, assets, music, { loop: true, volume: 0.16, spatialBlend: 0, bus: 'music' });
  }
  const saved = saves === undefined ? undefined : await CheckpointSave.read(saves, slot);
  let checkpoint = saved?.ok ? saved.value ?? undefined : undefined;
  const initialStatus = saved === undefined ? 'Saving unavailable' :
    saved.ok ? 'No checkpoint' :
    saved.error.code === 'storage-unavailable' ? 'Could not read checkpoint' : 'Unsupported checkpoint';
  if (checkpoint === undefined) report(initialStatus);
  let active = true;
  let saving = false;
  const save = async () => {
    if (saves === undefined || saving) return;
    saving = true;
    const [x, y, z] = world.get(player.entity, Transform).unwrap().pos;
    const { yaw, pitch } = player.readLook();
    const result = await CheckpointSave.write(saves, slot, { x: x!, y: y!, z: z!, yaw, pitch });
    saving = false;
    if (!active) return;
    report(result.ok ? 'Checkpoint saved' : 'Could not save checkpoint');
    if (result.ok) confirm?.play();
  };
  const releaseCommand = hud?.onCommand((command) => {
    if (command.kind === 'save-checkpoint') void save();
  });
  yield () => {
    active = false;
    releaseCommand?.();
  };
  return () => {
    // Fixed ticks may run while the scene is loading, before this player's body exists.
    if (checkpoint === undefined || !world.hasResource(PhysicsWorldResource)) return;
    if (!world.getResource(PhysicsWorldResource).hasBody(player.entity)) return;
    const resume = checkpoint;
    checkpoint = undefined;
    player.teleport([resume.x, resume.y, resume.z]);
    player.setLook({ yaw: resume.yaw, pitch: resume.pitch });
    report('Checkpoint restored');
  };
}
