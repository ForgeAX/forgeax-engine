import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import {
  type GamepadControllerDbApi,
  registerGamepadControllerDbLoader,
} from '@forgeax/engine-types/internal/domain-hooks';

export interface GamepadPluginOptions {
  /** Override SDL controller DB text loading (useful in tests or custom hosting). */
  readonly loadControllerDb?: () => Promise<string>;
}

/** Register the opt-in gamepad SDL controller-DB mapping loader (`controller-db` + 555 KB data). */
export function installGamepadControllerDb(options: GamepadPluginOptions = {}): void {
  registerGamepadControllerDbLoader({
    loadApi: () =>
      import('@forgeax/engine-input/controller-db').then(
        (m) => m as unknown as GamepadControllerDbApi,
      ),
    loadText: () =>
      options.loadControllerDb
        ? options.loadControllerDb()
        : import('@forgeax/engine-input/controller-db-data').then((m) =>
            m.loadBundledControllerDb(),
          ),
  });
}

/** Opt-in gamepad controller-DB mapping plugin (keeps 555 KB SDL DB out of non-gamepad builds). */
export function gamepadPlugin(options: GamepadPluginOptions = {}): Plugin {
  return definePlugin(
    {
      id: 'forgeax:gamepad',
      displayName: 'Gamepad Controller DB',
      realm: 'host',
      capabilities: ['dom'],
      origin: 'engine',
      summary: 'Enables SDL_GameControllerDB non-standard gamepad remapping on demand.',
    },
    {
      name: 'gamepad',
      apply() {
        installGamepadControllerDb(options);
      },
    },
  );
}
