import type { ExecutionBootstrapEntry } from '@forgeax/engine-app';
import { occlusionTiersPlugin } from './occlusion-tiers.fixture';

const entry: ExecutionBootstrapEntry = () => ({ plugins: [occlusionTiersPlugin] });

export default entry;
