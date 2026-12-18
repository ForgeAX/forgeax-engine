import type { ExecutionBootstrapEntry } from '@forgeax/engine-app';
import { terrainTiersAssetDecoders, terrainTiersPlugin } from './terrain-tiers.fixture';

const entry: ExecutionBootstrapEntry = () => ({
  plugins: [terrainTiersPlugin],
  assetDecoderMode: 'explicit',
  assetDecoders: terrainTiersAssetDecoders,
});

export default entry;
