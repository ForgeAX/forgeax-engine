import cloudShadow from '../cloud/shadow.wgsl?raw';
import { withoutImportPath } from './helpers.js';

/** Receiver-side cloud shadow lookup math shared by core PBR light modulation and volumetric clouds. */
export const CLOUD_SHADOW_WGSL = /*#__PURE__*/ withoutImportPath(cloudShadow);
