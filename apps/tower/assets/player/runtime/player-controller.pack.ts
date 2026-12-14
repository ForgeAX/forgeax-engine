import { definePack } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { KIT_PACKAGE_IDS, KIT_PLUGIN_GUIDS, guidText } from '../contracts/package-guids.ts';
import {
  SOULS_PLAYER_SERVICE_KEY,
  SoulsPlayerControllerResource,
  SoulsPlayerRuntimeController,
  createSoulsPlayerPlugin,
  soulsPlayerControllerPlugin,
  type DamageReceiverFn,
  type SoulsPlayerVfxBridge,
  type SyntheticPlayerInput,
} from './index.ts';

export const SOULS_PLAYER_CONTROLLER_SOURCE_KEY = 'plugin/souls-player-controller' as const;
export const SOULS_PLAYER_CONTROLLER_PLUGIN_GUID = guidText(KIT_PLUGIN_GUIDS.playerController);

export {
  SOULS_PLAYER_SERVICE_KEY,
  SoulsPlayerControllerResource,
  SoulsPlayerRuntimeController,
  createSoulsPlayerPlugin,
  soulsPlayerControllerPlugin,
  type DamageReceiverFn,
  type SoulsPlayerVfxBridge,
  type SyntheticPlayerInput,
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: KIT_PACKAGE_IDS.runtime,
  name: 'Souls Greatsword Player / Runtime Controller',
  build: () =>
    ok({
      [SOULS_PLAYER_CONTROLLER_SOURCE_KEY]: {
        kind: 'plugin',
        module: {
          specifier: './player-controller.pack.ts',
          export: 'soulsPlayerControllerPlugin',
        },
      },
    }),
});
