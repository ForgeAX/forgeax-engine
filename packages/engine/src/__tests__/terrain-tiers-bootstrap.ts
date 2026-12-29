import type { ExecutionBootstrapEntry } from '@forgeax/engine-app';
import { installTerrainRenderHostBridge } from '@forgeax/engine-terrain/render';
import { terrainTiersAssetDecoders, terrainTiersPlugin } from './terrain-tiers.fixture';

const entry: ExecutionBootstrapEntry = () => ({
  installTerrainRender: installTerrainRenderHostBridge,
  plugins: [terrainTiersPlugin],
  assetDecoderMode: 'explicit',
  assetDecoders: terrainTiersAssetDecoders,
});

export default entry;
