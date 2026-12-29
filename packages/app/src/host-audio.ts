import type { HostAudioConsumer } from '@forgeax/engine-audio/webaudio';
import { getAudioHostHooks } from '@forgeax/engine-types/internal/domain-hooks';
import type { ConfiguredAppOptions } from './configuration-core';
import { EngineConfigurationError } from './configuration-core';
import type { AppHostAdapter, CreateAppOptions } from './types';

/** The legacy execution binding may supply the same Host capability until 0.7. */
export function hostAudioBindingError(
  options: CreateAppOptions | undefined,
  adapter: AppHostAdapter | undefined,
): EngineConfigurationError | undefined {
  if (adapter?.createHostAudio === undefined || options?.execution?.createHostAudio === undefined)
    return undefined;
  return new EngineConfigurationError('configuration-invalid', {
    path: 'hostAdapter.createHostAudio',
    reason:
      'supply one Host audio factory through the adapter; remove the legacy execution factory',
  });
}

function createNoopHostAudioConsumer(): HostAudioConsumer {
  return {
    consume: () => undefined,
    state: () =>
      ({
        playing: 0,
        loaded: 0,
        muted: false,
        masterVolume: 1,
        buses: {},
        pending: 0,
        failed: 0,
        evicted: 0,
      }) as unknown as ReturnType<HostAudioConsumer['state']>,
    dispose() {},
    engine: undefined as unknown as HostAudioConsumer['engine'],
  };
}

/** Create one consumer from the resolved plan, including each replacement generation. */
export function createAppHostAudio(
  options: ConfiguredAppOptions | undefined,
  adapter: AppHostAdapter | undefined,
): HostAudioConsumer {
  const failure = hostAudioBindingError(options, adapter);
  if (failure !== undefined) throw failure;
  const factory = adapter?.createHostAudio ?? options?.execution?.createHostAudio;
  const budget = options?.startup?.settings.audio?.host;
  if (factory !== undefined) return factory(budget);
  const hook = getAudioHostHooks()?.createHostAudioConsumer;
  if (hook !== undefined) return hook(undefined, budget) as HostAudioConsumer;
  return createNoopHostAudioConsumer();
}
