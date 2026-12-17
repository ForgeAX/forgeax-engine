import type { ExecutionBootstrapEntry } from '@forgeax/engine-app';
import { terrainTiersPlugin } from './terrain-tiers.fixture';

const entry: ExecutionBootstrapEntry = () => ({ plugins: [terrainTiersPlugin] });

export default entry;
