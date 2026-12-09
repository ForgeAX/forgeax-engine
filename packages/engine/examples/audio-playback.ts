import { createApp } from '@forgeax/engine/app/browser';
import {
  AUDIO_ENGINE_RESOURCE_KEY,
  AudioListener,
  AudioSource,
  audioPlugin,
} from '@forgeax/engine/audio';
import { createHostAudioConsumer } from '@forgeax/engine/audio-webaudio';
import { Transform } from '@forgeax/engine/scene';
import type { AssetGuid } from '@forgeax/engine/types';

export async function runAudioExample(canvas: HTMLCanvasElement, clipGuid: AssetGuid) {
  const created = await createApp(
    canvas,
    { plugins: [audioPlugin()] },
    { createHostAudio: (options) => createHostAudioConsumer(undefined, options) },
  );
  if (!created.ok) throw created.error;
  const app = created.value;
  if (!app.assets) throw new Error('AssetRegistry unavailable');

  const loaded = await app.assets.load(clipGuid, 'audio');
  if (!loaded.ok) throw loaded.error;

  app.world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: AudioListener, data: {} },
    )
    .unwrap();

  app.world
    .spawn(
      { component: Transform, data: { pos: [0, 0, -2] } },
      {
        component: AudioSource,
        data: {
          clip: loaded.value,
          playing: true,
          loop: true,
          volume: 0.8,
          spatialBlend: 0,
          bus: 'music',
        },
      },
    )
    .unwrap();

  const backend = app.world.getResource(AUDIO_ENGINE_RESOURCE_KEY);
  backend.setBusVolume('music', 0.3);
  app.start().unwrap();
}
