import type { ExecutionBootstrapEntry } from '@forgeax/engine-app';
import { appWater } from '@forgeax/engine-water/app';
import { waterTiersPlugin } from './water-tiers.fixture';

const entry: ExecutionBootstrapEntry = () => ({ plugins: [waterTiersPlugin], water: appWater });

export default entry;
