import { definePack } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { KIT_PACKAGE_IDS } from '../contracts/package-guids.ts';
import {
  buildSlashRibbonMaterial,
  buildSparkParticleMaterial,
  getActiveSoulsPlayerVfxService,
  playerVfxPlugin,
  SOULS_PLAYER_VFX_GLOBAL_SYMBOL,
  SOULS_PLAYER_VFX_SERVICE_KEY,
  SoulsPlayerVfxServiceResource,
  type SoulsPlayerVfxPluginConfig,
  type SoulsPlayerVfxService,
  type SoulsPlayerVfxState,
} from './player-vfx-plugin.ts';

export {
  buildSlashRibbonMaterial,
  buildSparkParticleMaterial,
  getActiveSoulsPlayerVfxService,
  playerVfxPlugin,
  SOULS_PLAYER_VFX_GLOBAL_SYMBOL,
  SOULS_PLAYER_VFX_SERVICE_KEY,
  SoulsPlayerVfxServiceResource,
  type SoulsPlayerVfxPluginConfig,
  type SoulsPlayerVfxService,
  type SoulsPlayerVfxState,
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: KIT_PACKAGE_IDS.vfx,
  name: 'Souls Greatsword Player / Combat VFX & Audio',
  build: () =>
    ok({
      'material/souls-slash-ribbon': buildSlashRibbonMaterial(),
      'material/souls-spark-particle': buildSparkParticleMaterial(),
      'plugin/souls-player-vfx': {
        kind: 'plugin',
        module: {
          specifier: './player-vfx.pack.ts',
          export: 'playerVfxPlugin',
        },
      },
    }),
});
