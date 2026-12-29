import type { ExecutionBootstrapEntry } from '@forgeax/engine-app';
import { cloudSyncPlugin } from '@forgeax/engine-render/cloud';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { cloudTiersPlugin } from './cloud-tiers.fixture';

const entry: ExecutionBootstrapEntry = () => ({
  plugins: [cloudTiersPlugin],
  renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
});

export default entry;
