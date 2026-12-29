import { rapier3dBackendPlugin } from './backend.js';

/** The selected module owns its backend; WASM initialization remains lazy until activation. */
export default rapier3dBackendPlugin;
