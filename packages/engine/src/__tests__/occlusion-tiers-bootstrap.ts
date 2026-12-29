import type { ExecutionBootstrapEntry } from '@forgeax/engine-app';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { occlusionTiersPlugin } from './occlusion-tiers.fixture';

const entry: ExecutionBootstrapEntry = () => ({
  plugins: [occlusionTiersPlugin],
  renderPlugins: [standard3dBrowserPlugin()],
});

export default entry;
