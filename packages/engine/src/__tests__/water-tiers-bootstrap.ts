import type { ExecutionBootstrapEntry } from '@forgeax/engine-app';
import { waterTiersPlugin } from './water-tiers.fixture';

const entry: ExecutionBootstrapEntry = () => ({ plugins: [waterTiersPlugin] });

export default entry;
