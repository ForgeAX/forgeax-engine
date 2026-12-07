import type { ExecutionBootstrapEntry } from '@forgeax/engine-app';
import { cloudTiersPlugin } from './cloud-tiers.fixture';

const entry: ExecutionBootstrapEntry = () => ({ plugins: [cloudTiersPlugin] });

export default entry;
